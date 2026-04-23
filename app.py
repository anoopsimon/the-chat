from datetime import datetime, timezone
import os
from pathlib import Path
import sqlite3

from flask import Flask, abort, jsonify, render_template, request, send_file, send_from_directory
from flask_socketio import SocketIO, emit
from werkzeug.utils import secure_filename

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("CHAT_DB_PATH", BASE_DIR / "chat.db"))
VOICE_DIR = DB_PATH.parent / "voice"
ATTACH_DIR = DB_PATH.parent / "attachments"
app = Flask(__name__, static_folder="static", template_folder="templates")
app.config["SECRET_KEY"] = "chat-app"
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading")


def db_conn():
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with db_conn() as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL DEFAULT 'text', text TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL, starred INTEGER NOT NULL DEFAULT 0, masked INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, filename TEXT, mime_type TEXT, size_bytes INTEGER, storage_name TEXT)"
        )
        cols = {row["name"] for row in db.execute("PRAGMA table_info(messages)")}
        if "kind" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'")
        if "duration_ms" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN duration_ms INTEGER")
        if "starred" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0")
        if "masked" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN masked INTEGER NOT NULL DEFAULT 0")
        if "filename" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN filename TEXT")
        if "mime_type" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN mime_type TEXT")
        if "size_bytes" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN size_bytes INTEGER")
        if "storage_name" not in cols:
            db.execute("ALTER TABLE messages ADD COLUMN storage_name TEXT")
    VOICE_DIR.mkdir(parents=True, exist_ok=True)
    ATTACH_DIR.mkdir(parents=True, exist_ok=True)


def fetch_messages():
    with db_conn() as db:
        rows = db.execute(
            "SELECT id, kind, text, timestamp, starred, masked, duration_ms, filename, mime_type, size_bytes FROM messages ORDER BY starred DESC, id ASC"
        ).fetchall()
    messages = []
    for row in rows:
        item = dict(row)
        if item["kind"] == "voice":
            item["audio_url"] = f"/voice/{item['id']}.webm"
        elif item["kind"] == "file":
            item["file_url"] = f"/files/{item['id']}"
        messages.append(item)
    return messages


def save_message(text):
    ts = datetime.now(timezone.utc).isoformat()
    with db_conn() as db:
        rowid = db.execute("INSERT INTO messages (kind, text, timestamp) VALUES ('text', ?, ?)", (text, ts)).lastrowid
    return {"id": rowid, "kind": "text", "text": text, "timestamp": ts, "starred": 0, "masked": 0, "duration_ms": None, "filename": None, "mime_type": None, "size_bytes": None}


def load_message(message_id):
    with db_conn() as db:
        row = db.execute(
            "SELECT id, kind, text, timestamp, starred, masked, duration_ms, filename, mime_type, size_bytes, storage_name FROM messages WHERE id = ?",
            (message_id,),
        ).fetchone()
    if not row:
        return None
    item = dict(row)
    if item["kind"] == "voice":
        item["audio_url"] = f"/voice/{item['id']}.webm"
    elif item["kind"] == "file":
        item["file_url"] = f"/files/{item['id']}"
    return item


def delete_message(message_id):
    message = load_message(message_id)
    if not message:
        return None
    with db_conn() as db:
        db.execute("DELETE FROM messages WHERE id = ?", (message_id,))
    if message["kind"] == "voice":
        path = VOICE_DIR / f"{message_id}.webm"
        if path.exists():
            path.unlink()
    elif message["kind"] == "file":
        path = ATTACH_DIR / (message.get("storage_name") or "")
        if path.exists():
            path.unlink()
    return message


def set_star(message_id, starred):
    with db_conn() as db:
        db.execute("UPDATE messages SET starred = ? WHERE id = ?", (1 if starred else 0, message_id))
    return load_message(message_id)


def set_mask(message_id, masked):
    with db_conn() as db:
        db.execute("UPDATE messages SET masked = ? WHERE id = ?", (1 if masked else 0, message_id))
    return load_message(message_id)


def save_voice(blob, duration_ms=None):
    ts = datetime.now(timezone.utc).isoformat()
    with db_conn() as db:
        rowid = db.execute(
            "INSERT INTO messages (kind, text, timestamp, duration_ms) VALUES ('voice', '', ?, ?)",
            (ts, duration_ms),
        ).lastrowid
    path = VOICE_DIR / f"{rowid}.webm"
    try:
        blob.save(path)
    except Exception:
        with db_conn() as db:
            db.execute("DELETE FROM messages WHERE id = ?", (rowid,))
        raise
    return load_message(rowid)


def save_attachment(upload):
    ts = datetime.now(timezone.utc).isoformat()
    filename = secure_filename(upload.filename or "") or "attachment"
    mime_type = upload.mimetype or "application/octet-stream"
    if mime_type.startswith("video/"):
        raise ValueError("video files are not supported")
    with db_conn() as db:
        rowid = db.execute(
            "INSERT INTO messages (kind, text, timestamp, filename, mime_type, size_bytes, storage_name) VALUES ('file', '', ?, ?, ?, 0, '')",
            (ts, filename, mime_type),
        ).lastrowid
    storage_name = f"{rowid}_{filename}"
    path = ATTACH_DIR / storage_name
    try:
        upload.save(path)
        size_bytes = path.stat().st_size
        with db_conn() as db:
            db.execute(
                "UPDATE messages SET storage_name = ?, size_bytes = ? WHERE id = ?",
                (storage_name, size_bytes, rowid),
            )
    except Exception:
        if path.exists():
            path.unlink()
        with db_conn() as db:
            db.execute("DELETE FROM messages WHERE id = ?", (rowid,))
        raise
    return load_message(rowid)


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/messages")
def messages():
    return jsonify(fetch_messages())


@app.route("/service-worker.js")
def service_worker():
    resp = send_from_directory(app.static_folder, "service-worker.js")
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


@app.route("/voice/<int:message_id>.webm")
def voice(message_id):
    path = VOICE_DIR / f"{message_id}.webm"
    if not path.exists():
        abort(404)
    return send_from_directory(VOICE_DIR, path.name, mimetype="audio/webm")


@app.route("/files/<int:message_id>")
def file_attachment(message_id):
    message = load_message(message_id)
    if not message or message.get("kind") != "file":
        abort(404)
    storage_name = message.get("storage_name")
    if not storage_name:
        abort(404)
    path = ATTACH_DIR / storage_name
    if not path.is_file():
        abort(404)
    return send_file(path, mimetype=message.get("mime_type") or "application/octet-stream", as_attachment=False, download_name=message.get("filename") or path.name)


@socketio.on("connect")
def handle_connect():
    emit("messages", fetch_messages())


@socketio.on("send_message")
def handle_send_message(data):
    text = ((data or {}).get("text") or "").strip()
    if text:
        emit("new_message", save_message(text), broadcast=True)


@socketio.on("toggle_star")
def handle_toggle_star(data):
    payload = data or {}
    message_id = int(payload.get("id") or 0)
    starred = bool(payload.get("starred"))
    message = set_star(message_id, starred)
    if message:
        emit("message_updated", message, broadcast=True)


@socketio.on("toggle_mask")
def handle_toggle_mask(data):
    payload = data or {}
    message_id = int(payload.get("id") or 0)
    masked = bool(payload.get("masked"))
    message = set_mask(message_id, masked)
    if message:
        emit("message_updated", message, broadcast=True)


@app.post("/voice")
def upload_voice():
    clip = request.files.get("clip")
    if not clip:
        return jsonify({"error": "missing clip"}), 400
    try:
        duration_ms = int(float(request.form.get("duration_ms") or 0))
    except ValueError:
        duration_ms = None
    message = save_voice(clip, duration_ms)
    socketio.emit("new_message", message)
    return jsonify(message)


@app.post("/attachment")
def upload_attachment():
    upload = request.files.get("file")
    if not upload or not upload.filename:
        return jsonify({"error": "missing file"}), 400
    try:
        message = save_attachment(upload)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    socketio.emit("new_message", message)
    return jsonify(message)


@app.post("/stars/clear")
def clear_stars():
    with db_conn() as db:
        db.execute("UPDATE messages SET starred = 0 WHERE starred = 1")
    messages = fetch_messages()
    socketio.emit("messages", messages)
    return jsonify(messages)


@app.post("/chat/clear")
def clear_chat():
    with db_conn() as db:
        db.execute("DELETE FROM messages")
    for clip in VOICE_DIR.glob("*.webm"):
        clip.unlink(missing_ok=True)
    for file in ATTACH_DIR.glob("*"):
        file.unlink(missing_ok=True)
    socketio.emit("messages", [])
    return jsonify([])


@app.delete("/messages/<int:message_id>")
def remove_message(message_id):
    message = delete_message(message_id)
    if not message:
        return jsonify({"error": "not found"}), 404
    socketio.emit("message_deleted", {"id": message_id})
    return jsonify({"id": message_id})


init_db()


if __name__ == "__main__":
    socketio.run(app, host="0.0.0.0", port=5000, allow_unsafe_werkzeug=True)
