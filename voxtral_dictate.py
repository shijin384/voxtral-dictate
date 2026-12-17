#!/usr/bin/env python3
"""Voice to text everywhere on Linux, powered by the Voxtral realtime API.

Bind this script to a GNOME keyboard shortcut (default Alt+T).
First press: starts streaming the microphone to Voxtral. The process stays
alive for the whole recording and writes the live transcript to a state
file that the GNOME Shell extension shows under the bubble.
Second press: asks that process to stop. It then pastes the final
transcript at the cursor. If text is selected, the paste replaces it.
"""

import base64
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

try:
    from websockets.exceptions import InvalidStatus, WebSocketException
    from websockets.sync.client import connect
except ImportError:
    connect = None

APP_NAME = "voxtral-dictate"
REALTIME_URL = "wss://api.mistral.ai/v1/audio/transcriptions/realtime"

CONFIG_FILE = Path.home() / ".config" / APP_NAME / "config"
RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / APP_NAME
PID_FILE = RUNTIME_DIR / "recorder.pid"
LOCK_FILE = RUNTIME_DIR / "transcribe.lock"
LIVE_FILE = RUNTIME_DIR / "live.txt"
YDOTOOL_SOCKET = Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / ".ydotool_socket"
SCRIPT_NAME = Path(__file__).name

SAMPLE_RATE = 16000
# 100 ms of 16 kHz mono s16le audio
CHUNK_BYTES = 3200
LOCK_STALE_SECONDS = 180
CONNECT_TIMEOUT_SECONDS = 10
FINAL_TIMEOUT_SECONDS = 30

DEFAULT_CONFIG = {
    "MISTRAL_API_KEY": "",
    "REALTIME_MODEL": "voxtral-mini-transcribe-realtime-3",
    "STREAMING_DELAY_MS": "480",
    "LANGUAGE": "",
    "MAX_DURATION_SECONDS": "300",
    "RESTORE_CLIPBOARD": "true",
    "PASTE_COMBO": "shift+insert",
}

# Linux input event codes for the keys allowed in PASTE_COMBO
KEY_CODES = {
    "ctrl": 29,
    "shift": 42,
    "alt": 56,
    "super": 125,
    "insert": 110,
    "v": 47,
}


class TranscriptionError(Exception):
    pass


def notify(message, urgency="normal"):
    # notify-send interprets the body as markup, escape it (ampersand first)
    body = message.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    subprocess.run(
        [
            "notify-send",
            "--app-name", APP_NAME,
            "--urgency", urgency,
            "--icon", "audio-input-microphone",
            "--hint", f"string:x-canonical-private-synchronous:{APP_NAME}",
            "Voxtral Dictate",
            body,
        ],
        check=False,
    )


def load_config():
    config = dict(DEFAULT_CONFIG)
    if not CONFIG_FILE.exists():
        return config

    for line in CONFIG_FILE.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        config[key.strip()] = value.strip().strip("\"'")
    return config


def get_api_key(config):
    """Prefer the GNOME keyring, fall back to the config file."""
    lookup = subprocess.run(
        ["secret-tool", "lookup", "service", APP_NAME],
        capture_output=True,
        text=True,
    )
    if lookup.returncode == 0 and lookup.stdout.strip():
        return lookup.stdout.strip()
    return config["MISTRAL_API_KEY"]


def write_live_text(text):
    # Atomic replace so the extension never reads a half written file
    temporary = RUNTIME_DIR / "live.txt.tmp"
    temporary.write_text(text)
    os.replace(temporary, LIVE_FILE)


def clear_stale_lock():
    try:
        if time.time() - LOCK_FILE.stat().st_mtime > LOCK_STALE_SECONDS:
            LOCK_FILE.unlink(missing_ok=True)
    except OSError:
        pass


def request_stop():
    """Ask the running recording process to stop, return False if there is none."""
    try:
        pid = int(PID_FILE.read_text().split()[0])
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes()
    except (ValueError, IndexError, OSError):
        return False

    # The PID may have been reused by another process, only signal our own
    if SCRIPT_NAME.encode() not in cmdline:
        return False

    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return False
    return True


def start_recorder(config):
    log_path = RUNTIME_DIR / "recorder.log"
    command = [
        "arecord", "-q",
        "-t", "raw",
        "-f", "S16_LE", "-r", str(SAMPLE_RATE), "-c", "1",
        "-d", config["MAX_DURATION_SECONDS"],
    ]
    with open(log_path, "wb") as log_file:
        return subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=log_file,
            start_new_session=True,
        )


def pump_audio(stream, chunks):
    """Read the recorder output into the queue, None marks the end of audio."""
    while True:
        chunk = stream.read(CHUNK_BYTES)
        if not chunk:
            chunks.put(None)
            return
        chunks.put(chunk)


def recorder_error_message():
    log_path = RUNTIME_DIR / "recorder.log"
    try:
        stderr = log_path.read_bytes().decode(errors="replace").strip()
    except OSError:
        stderr = ""
    detail = f" {stderr[-200:]}" if stderr else ""
    return f"Could not start recording (microphone busy or missing?){detail}"


def open_session(config):
    """Connect to the realtime API and configure the session."""
    url = f"{REALTIME_URL}?model={config['REALTIME_MODEL']}"
    headers = {"Authorization": f"Bearer {config['MISTRAL_API_KEY']}"}
    try:
        connection = connect(
            url, additional_headers=headers, open_timeout=CONNECT_TIMEOUT_SECONDS
        )
        created = json.loads(connection.recv(timeout=CONNECT_TIMEOUT_SECONDS))
    except InvalidStatus as error:
        status = error.response.status_code
        raise TranscriptionError(f"Voxtral API refused the connection ({status})")
    except (OSError, TimeoutError, WebSocketException, ValueError) as error:
        raise TranscriptionError(f"Network error: {str(error)[:200]}")

    if created.get("type") != "session.created":
        connection.close()
        raise TranscriptionError(event_error_message(created))

    session = {
        "audio_format": {"encoding": "pcm_s16le", "sample_rate": SAMPLE_RATE},
        "target_streaming_delay_ms": int(config["STREAMING_DELAY_MS"]),
    }
    if config["LANGUAGE"]:
        session["language"] = config["LANGUAGE"]
    connection.send(json.dumps({"type": "session.update", "session": session}))
    return connection


def event_error_message(event):
    error = event.get("error")
    message = error.get("message") if isinstance(error, dict) else None
    return f"Voxtral API error: {str(message or event)[:200]}"


class TranscriptCollector:
    """Receives the realtime events and keeps the transcript up to date."""

    def __init__(self):
        self.text = ""
        self.final_text = None
        self.error = None
        self.done = threading.Event()

    def run(self, connection):
        try:
            for message in connection:
                if self._handle(json.loads(message)):
                    return
        except (WebSocketException, OSError, ValueError) as error:
            self.error = f"Connection to Voxtral lost: {str(error)[:200]}"
        finally:
            self.done.set()

    def _handle(self, event):
        """Process one event, return True once the session is over."""
        event_type = event.get("type")
        if event_type == "transcription.text.delta":
            # Deltas carry their own spaces and are never corrected later
            self.text += event.get("text", "")
            write_live_text(self.text)
            return False
        if event_type == "transcription.done":
            self.final_text = event.get("text", self.text)
            return True
        if event_type == "error":
            self.error = event_error_message(event)
            return True
        return False


def has_legacy_ydotool():
    """ydotool 1.0+ documents the raw <keycode>:<pressed> syntax, 0.1.x does not.

    Some 1.0 builds (ex: Ubuntu 26.04) reject --version, so it cannot be used
    to tell both versions apart.
    """
    result = subprocess.run(
        ["ydotool", "key", "--help"], capture_output=True, text=True
    )
    return "<keycode>:<pressed>" not in (result.stdout + result.stderr)


def build_key_sequence(combo):
    """Turn a combo like 'shift+insert' into ydotool key arguments, or None."""
    parts = [part.strip() for part in combo.lower().split("+")]
    for part in parts:
        if part not in KEY_CODES:
            notify(f"Unknown key '{part}' in PASTE_COMBO", urgency="critical")
            return None

    # ydotool 0.1.x (the version packaged by Ubuntu 24.04) expects key names
    # like "shift+insert". Feeding it code:value pairs makes it type garbage keys
    if has_legacy_ydotool():
        return ["+".join(parts)]

    # ydotool 1.0+ expects raw code:value events, press in order then
    # release in reverse order
    codes = [KEY_CODES[part] for part in parts]
    presses = [f"{code}:1" for code in codes]
    releases = [f"{code}:0" for code in reversed(codes)]
    return presses + releases


def press_key_sequence(sequence):
    env = dict(os.environ, YDOTOOL_SOCKET=str(YDOTOOL_SOCKET))
    result = subprocess.run(
        ["ydotool", "key", *sequence],
        env=env,
        capture_output=True,
    )
    return result.returncode == 0


def get_text_clipboard(is_primary=False):
    """Return the buffer contents when it is plain text, else None."""
    paste = ["wl-paste", "--primary"] if is_primary else ["wl-paste"]
    types = subprocess.run(
        [*paste, "--list-types"], capture_output=True, text=True
    )
    if types.returncode != 0:
        return None

    has_text_type = any(
        mime.startswith("text/") or mime in ("UTF8_STRING", "TEXT", "STRING")
        for mime in types.stdout.split()
    )
    if not has_text_type:
        return None

    previous = subprocess.run([*paste, "--no-newline"], capture_output=True)
    if previous.returncode != 0:
        return None
    return previous.stdout


def restore_clipboard(clipboard_contents, primary_contents):
    # Give the focused app time to read the transcript before restoring
    time.sleep(1.0)
    if clipboard_contents is not None:
        subprocess.run(["wl-copy", "--"], input=clipboard_contents, check=False)
    if primary_contents is not None:
        subprocess.run(
            ["wl-copy", "--primary", "--"], input=primary_contents, check=False
        )


def inject_text(text, config):
    """Paste the text at the cursor, return True if the keystroke was sent."""
    copy = subprocess.run(["wl-copy", "--", text], check=False)
    if copy.returncode != 0:
        notify("Could not copy the transcript to the clipboard", urgency="critical")
        return False

    # Some apps treat shift+insert as "paste the PRIMARY selection" instead of
    # the clipboard, so fill both buffers. Best effort: a primary copy failure
    # must not block the paste since the clipboard already holds the transcript
    subprocess.run(["wl-copy", "--primary", "--", text], check=False)
    time.sleep(0.15)

    sequence = build_key_sequence(config["PASTE_COMBO"])
    if sequence is None:
        return False

    if not press_key_sequence(sequence):
        notify(
            "Transcript copied to clipboard (ydotool is not running, paste manually)",
            urgency="critical",
        )
        return False
    return True


def paste_transcript(text, config):
    should_restore = config["RESTORE_CLIPBOARD"].lower() == "true"
    previous_clipboard = get_text_clipboard() if should_restore else None
    previous_primary = get_text_clipboard(is_primary=True) if should_restore else None

    if not inject_text(text, config):
        return

    # The pasted text appearing at the cursor is the success feedback
    if previous_clipboard is not None or previous_primary is not None:
        restore_clipboard(previous_clipboard, previous_primary)


def stream_until_stopped(connection, session):
    """Send the microphone audio until a stop is requested or audio ends.

    Return the number of audio bytes sent.
    """
    recorder = session["recorder"]
    chunks = session["chunks"]
    collector = session["collector"]
    stop_requested = session["stop_requested"]

    sent_bytes = 0
    while not collector.done.is_set():
        if stop_requested.is_set() and recorder.poll() is None:
            # The pump thread keeps draining what arecord already captured
            recorder.terminate()
        try:
            chunk = chunks.get(timeout=0.1)
        except queue.Empty:
            continue
        if chunk is None:
            break
        connection.send(json.dumps({
            "type": "input_audio.append",
            "audio": base64.b64encode(chunk).decode("ascii"),
        }))
        sent_bytes += len(chunk)
    return sent_bytes


def record_and_transcribe(config):
    stop_requested = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop_requested.set())

    # The extension shows the recording bubble as soon as the pid file appears
    LIVE_FILE.unlink(missing_ok=True)
    PID_FILE.write_text(f"{os.getpid()}\n")
    recorder = start_recorder(config)
    connection = None
    try:
        # Capture starts right away and is queued while the connection opens,
        # so the first words are not lost
        chunks = queue.Queue()
        threading.Thread(
            target=pump_audio, args=(recorder.stdout, chunks), daemon=True
        ).start()

        connection = open_session(config)
        collector = TranscriptCollector()
        threading.Thread(
            target=collector.run, args=(connection,), daemon=True
        ).start()

        session = {
            "recorder": recorder,
            "chunks": chunks,
            "collector": collector,
            "stop_requested": stop_requested,
        }
        sent_bytes = stream_until_stopped(connection, session)

        PID_FILE.unlink(missing_ok=True)
        LOCK_FILE.touch()
        if recorder.poll() is None:
            recorder.terminate()

        if collector.error is not None:
            raise TranscriptionError(collector.error)
        if sent_bytes == 0 and recorder.wait() != 0:
            notify(recorder_error_message(), urgency="critical")
            return
        if sent_bytes < CHUNK_BYTES:
            notify("Nothing recorded")
            return

        connection.send(json.dumps({"type": "input_audio.end"}))
        if not collector.done.wait(FINAL_TIMEOUT_SECONDS):
            raise TranscriptionError("Voxtral did not finish the transcription in time")
        if collector.error is not None:
            raise TranscriptionError(collector.error)

        text = (collector.final_text or "").strip()
        if not text:
            notify("No speech detected")
            return
        paste_transcript(text, config)
    except TranscriptionError as error:
        notify(str(error), urgency="critical")
    except WebSocketException as error:
        notify(f"Connection to Voxtral lost: {str(error)[:200]}", urgency="critical")
    finally:
        if recorder.poll() is None:
            recorder.kill()
        if connection is not None:
            connection.close()
        PID_FILE.unlink(missing_ok=True)
        LOCK_FILE.unlink(missing_ok=True)
        LIVE_FILE.unlink(missing_ok=True)


def main():
    RUNTIME_DIR.mkdir(parents=True, exist_ok=True)

    if PID_FILE.exists():
        if request_stop():
            return
        # Leftover from a crashed recording, start a fresh one
        PID_FILE.unlink(missing_ok=True)

    if connect is None:
        notify(
            "Missing Python websockets library, install it with: "
            "sudo apt install python3-websockets",
            urgency="critical",
        )
        sys.exit(1)

    config = load_config()
    config["MISTRAL_API_KEY"] = get_api_key(config)
    if not config["MISTRAL_API_KEY"]:
        notify(
            "Missing API key, store it with: secret-tool store "
            f"--label 'Voxtral API key' service {APP_NAME}",
            urgency="critical",
        )
        sys.exit(1)

    if not config["STREAMING_DELAY_MS"].isdigit():
        notify(
            "STREAMING_DELAY_MS must be a number of milliseconds (ex: 480)",
            urgency="critical",
        )
        sys.exit(1)

    clear_stale_lock()
    record_and_transcribe(config)


if __name__ == "__main__":
    main()
