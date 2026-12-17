#!/usr/bin/env python3
"""Voice to text everywhere on Linux, powered by the Voxtral API.

Bind this script to a GNOME keyboard shortcut (default Alt+T).
First press: starts recording the microphone.
Second press: stops recording, transcribes through Voxtral and pastes
the transcript at the cursor. If text is selected, the paste replaces it.
"""

import json
import math
import os
import signal
import socket
import subprocess
import sys
import time
from array import array
from pathlib import Path

APP_NAME = "voxtral-dictate"
API_URL = "https://api.mistral.ai/v1/audio/transcriptions"

CONFIG_FILE = Path.home() / ".config" / APP_NAME / "config"
RUNTIME_DIR = Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / APP_NAME
PID_FILE = RUNTIME_DIR / "recorder.pid"
LOCK_FILE = RUNTIME_DIR / "transcribe.lock"
YDOTOOL_SOCKET = Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / ".ydotool_socket"

# Settings shared with the GNOME Shell extension (see extension/prefs.js)
SETTINGS_SCHEMA = "org.gnome.shell.extensions.voxtral-dictate"
SETTINGS_SCHEMA_DIR = (
    Path.home() / ".local" / "share" / "gnome-shell" / "extensions"
    / "voxtral-dictate@iles" / "schemas"
)
# Transcription engines, picked in the settings window. "api" is Voxtral
# through the Mistral API, the others run on this computer through
# local_transcriber.py. To add a local engine, register its loader there,
# then list it here (with the path proving it is installed) and in prefs.js
DEFAULT_ENGINE = "api"
LOCAL_DIR = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / APP_NAME
LOCAL_PYTHON = LOCAL_DIR / "venv" / "bin" / "python"
LOCAL_MODELS_DIR = LOCAL_DIR / "models"
LOCAL_ENGINES = {
    "parakeet": LOCAL_MODELS_DIR / "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
}
LOCAL_TRANSCRIBER = Path(__file__).resolve().parent / "local_transcriber.py"
# Local engine used when the API is rate limited or unreachable, if enabled
# in the settings
FALLBACK_ENGINE = "parakeet"
# Stays under LOCK_STALE_SECONDS so a slow run never loses its lock
LOCAL_TIMEOUT_SECONDS = 170
# Servers keeping a local model in memory, when enabled in the settings
LOCAL_SERVER_LOG = RUNTIME_DIR / "local-server.log"
LOCAL_SERVER_START_SECONDS = 10

WAV_HEADER_BYTES = 44
# 16 kHz mono s16le audio
BYTES_PER_SECOND = 16000 * 2
# Shorter recordings are accidental presses, they are not sent to the API
MIN_RECORDING_SECONDS = 0.5
# Speech detection works on 30 ms frames. A recording is sent only when it
# holds at least this much audio louder than SPEECH_THRESHOLD
SPEECH_FRAME_BYTES = int(BYTES_PER_SECOND * 0.03)
MIN_SPEECH_SECONDS = 0.3
LOCK_STALE_SECONDS = 180
WAV_STALE_SECONDS = 600

DEFAULT_CONFIG = {
    "MISTRAL_API_KEY": "",
    "MODEL": "voxtral-mini-latest",
    "LANGUAGE": "",
    "MAX_DURATION_SECONDS": "300",
    "RESTORE_CLIPBOARD": "true",
    "PASTE_COMBO": "shift+insert",
    "SPEECH_THRESHOLD": "300",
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


class ApiUnavailableError(TranscriptionError):
    """The Mistral API could not transcribe: rate limited or unreachable.

    The local fallback engine can take over, fallback_notice tells the user why.
    """

    def __init__(self, message, fallback_notice):
        super().__init__(message)
        self.fallback_notice = fallback_notice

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


def start_recording(config):
    # Leftover wavs can remain after a crash. Only sweep genuinely stale files:
    # crash leftovers are minutes or hours old, while a wav from an in-flight
    # transcription (between recorder stop and curl opening the file) is only
    # seconds old and must not be deleted
    for stale_wav in RUNTIME_DIR.glob("recording-*.wav"):
        try:
            if time.time() - stale_wav.stat().st_mtime > WAV_STALE_SECONDS:
                stale_wav.unlink(missing_ok=True)
        except OSError:
            # The file vanished between glob and stat, nothing to clean
            continue

    # The toggle process pid is unique per press, one wav per recording
    wav_path = RUNTIME_DIR / f"recording-{os.getpid()}.wav"
    log_path = RUNTIME_DIR / "recorder.log"
    command = [
        "arecord", "-q",
        "-f", "S16_LE", "-r", "16000", "-c", "1",
        "-d", config["MAX_DURATION_SECONDS"],
        str(wav_path),
    ]
    with open(log_path, "wb") as log_file:
        process = subprocess.Popen(
            command, start_new_session=True, stderr=log_file
        )
    # Write the PID file right away so a double-press turns into a normal
    # start then stop instead of spawning a second orphan recorder
    PID_FILE.write_text(f"{process.pid}\n{wav_path}\n")
    time.sleep(0.3)
    if process.poll() is not None:
        PID_FILE.unlink(missing_ok=True)
        stderr = log_path.read_bytes().decode(errors="replace").strip()
        detail = f" {stderr[-200:]}" if stderr else ""
        notify(
            f"Could not start recording (microphone busy or missing?){detail}",
            urgency="critical",
        )
        return

    # No notification here: the GNOME Shell extension shows the recording
    # bubble as soon as the pid file appears


def stop_recorder():
    """Stop the recorder and return its wav path, or None if there is none."""
    try:
        pid_line, path_line = PID_FILE.read_text().splitlines()[:2]
        pid = int(pid_line.strip())
        if not path_line.strip():
            raise ValueError("missing wav path")
        wav_path = Path(path_line.strip())
    except (ValueError, OSError):
        PID_FILE.unlink(missing_ok=True)
        return None

    PID_FILE.unlink(missing_ok=True)

    # Only kill the process if the PID still belongs to arecord
    try:
        comm = Path(f"/proc/{pid}/comm").read_text().strip()
    except OSError:
        # Stale PID, the recorder is already gone
        return wav_path
    if comm != "arecord":
        # The PID was reused by another process, do not kill it
        return wav_path

    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        # Recorder already exited (e.g. max duration reached), the wav is final
        return wav_path

    # arecord finalizes the WAV header on SIGTERM, wait for it to exit
    for _ in range(40):
        if not Path(f"/proc/{pid}").exists():
            break
        time.sleep(0.05)
    return wav_path


def frame_level(frame):
    """Root mean square level of a frame of s16le samples."""
    samples = array("h", frame)
    if sys.byteorder == "big":
        samples.byteswap()
    return math.sqrt(sum(sample * sample for sample in samples) / len(samples))


def has_speech(audio, threshold):
    """Tell whether the audio holds enough loud frames to be worth sending.

    The scan stops as soon as enough speech is found, so it stays fast for
    normal dictations and only reads silent recordings to the end.
    """
    min_speech_frames = math.ceil(
        MIN_SPEECH_SECONDS * BYTES_PER_SECOND / SPEECH_FRAME_BYTES
    )
    speech_frames = 0
    # Drop a trailing half sample if the recorder was cut mid-write
    usable_bytes = len(audio) - len(audio) % 2
    for start in range(0, usable_bytes - SPEECH_FRAME_BYTES + 1, SPEECH_FRAME_BYTES):
        frame = audio[start:start + SPEECH_FRAME_BYTES]
        if frame_level(frame) < threshold:
            continue
        speech_frames += 1
        if speech_frames >= min_speech_frames:
            return True
    return False


def skip_reason(wav_path, config):
    """Return why the recording should not be sent to the API, or None."""
    if wav_path is None or not wav_path.exists():
        return "Nothing recorded"

    audio = wav_path.read_bytes()[WAV_HEADER_BYTES:]
    if len(audio) < MIN_RECORDING_SECONDS * BYTES_PER_SECOND:
        return "Recording too short, nothing sent"

    raw_threshold = config["SPEECH_THRESHOLD"]
    # An invalid value falls back to the default rather than losing the dictation
    threshold = int(raw_threshold if raw_threshold.isdigit() else DEFAULT_CONFIG["SPEECH_THRESHOLD"])
    # A threshold of 0 disables speech detection
    if threshold > 0 and not has_speech(audio, threshold):
        return "No speech detected, nothing sent"
    return None


def read_setting(key):
    """Return a setting of the settings window as a string, or None."""
    result = subprocess.run(
        ["gsettings", "--schemadir", str(SETTINGS_SCHEMA_DIR), "get", SETTINGS_SCHEMA, key],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        # Extension not installed or older schema
        return None
    return result.stdout.strip().strip("'")


def read_engine():
    """Return the transcription engine chosen in the settings window."""
    engine = read_setting("transcription-engine")
    # Keep the historical behavior when the setting is missing
    return engine if engine in LOCAL_ENGINES or engine == "api" else DEFAULT_ENGINE


def local_socket(engine):
    return RUNTIME_DIR / f"local-{engine}.sock"


def ask_local_server(request, timeout):
    """Send one request line to a local server and return its JSON reply."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        client.connect(str(request["socket"]))
        client.sendall(request["message"].encode() + b"\n")
        data = b""
        while not data.endswith(b"\n"):
            chunk = client.recv(65536)
            if not chunk:
                break
            data += chunk
    return json.loads(data) if data else {}


def is_local_server_running(engine):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        try:
            # An empty line is a liveness probe, the server answers nothing
            probe.connect(str(local_socket(engine)))
            probe.sendall(b"\n")
        except OSError:
            return False
    return True


def start_local_server(engine):
    """Start the server keeping the model in memory, unless it already runs."""
    if not LOCAL_ENGINES[engine].exists() or is_local_server_running(engine):
        return
    with open(LOCAL_SERVER_LOG, "ab") as log_file:
        subprocess.Popen(
            [
                str(LOCAL_PYTHON), str(LOCAL_TRANSCRIBER), "--serve",
                engine, str(LOCAL_MODELS_DIR), str(local_socket(engine)),
            ],
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=log_file,
            start_new_session=True,
        )


def stop_local_servers(kept_engine=None):
    """Free the memory of every local server but the kept one."""
    for engine in LOCAL_ENGINES:
        if engine == kept_engine or not local_socket(engine).exists():
            continue
        try:
            ask_local_server({"socket": local_socket(engine), "message": "quit"}, timeout=2)
        except (OSError, ValueError):
            pass


def wait_for_local_server(engine):
    # The socket appears right after the server starts, before the model loads
    deadline = time.time() + LOCAL_SERVER_START_SECONDS
    while time.time() < deadline:
        if local_socket(engine).exists():
            return True
        time.sleep(0.1)
    return False


def transcribe_with_local_server(config, wav_path):
    """Return the transcript from the in-memory model, or None to fall back."""
    engine = config["ENGINE"]
    start_local_server(engine)
    if not wait_for_local_server(engine):
        return None
    message = json.dumps({"wav": str(wav_path), "language": config["LANGUAGE"]})
    request = {"socket": local_socket(engine), "message": message}
    try:
        reply = ask_local_server(request, timeout=LOCAL_TIMEOUT_SECONDS)
    except (OSError, ValueError):
        return None
    if "error" in reply:
        raise TranscriptionError(f"Local transcription failed: {reply['error']}")
    return reply.get("text", "").strip()


def transcribe_locally(config, wav_path):
    engine = config["ENGINE"]
    if not LOCAL_PYTHON.exists() or not LOCAL_ENGINES[engine].exists():
        raise TranscriptionError(
            f"Local model {engine} not installed, run setup-local-model.sh from the repo"
        )

    if config["KEEP_LOCAL_LOADED"]:
        text = transcribe_with_local_server(config, wav_path)
        if text is not None:
            return text
        # Server unreachable: a one-shot run still gets the dictation through

    try:
        result = subprocess.run(
            [
                str(LOCAL_PYTHON), str(LOCAL_TRANSCRIBER),
                engine, str(LOCAL_MODELS_DIR), str(wav_path), config["LANGUAGE"],
            ],
            capture_output=True,
            text=True,
            timeout=LOCAL_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        raise TranscriptionError("Local transcription took too long")
    if result.returncode != 0:
        raise TranscriptionError(
            f"Local transcription failed: {result.stderr.strip()[-200:]}"
        )
    return result.stdout.strip()


def transcribe_with_engine(config, wav_path):
    if config["ENGINE"] in LOCAL_ENGINES:
        return transcribe_locally(config, wav_path)

    try:
        return transcribe(config, wav_path)
    except ApiUnavailableError as error:
        if not config["SHOULD_FALLBACK"]:
            raise
        # Tells why this transcript may read a bit differently
        notify(f"{error.fallback_notice}, transcribing locally with Parakeet")

    # KEEP_LOCAL_LOADED already follows the fallback memory setting
    return transcribe_locally(dict(config, ENGINE=FALLBACK_ENGINE), wav_path)


def api_error_message(body, status):
    try:
        payload = json.loads(body)
        detail = payload.get("message") or payload.get("detail") or body
    except (ValueError, AttributeError):
        detail = body
    return f"Voxtral API error ({status}): {str(detail)[:200]}"


def transcribe(config, wav_path):
    # The API key goes through a curl config on stdin so it never shows in /proc
    curl_config = [
        f'url = "{API_URL}"',
        f'header = "Authorization: Bearer {config["MISTRAL_API_KEY"]}"',
        f'form = "file=@{wav_path}"',
        f'form = "model={config["MODEL"]}"',
        "silent",
        "show-error",
        # Fails fast when offline, so the local fallback does not wait long
        "connect-timeout = 5",
        "max-time = 120",
        'write-out = "\\n%{http_code}"',
    ]
    if config["LANGUAGE"]:
        curl_config.append(f'form = "language={config["LANGUAGE"]}"')

    result = subprocess.run(
        ["curl", "--config", "-"],
        input="\n".join(curl_config),
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise ApiUnavailableError(
            f"Network error: {result.stderr.strip()[:200]}",
            fallback_notice="Mistral API unreachable",
        )

    body, _, status = result.stdout.rpartition("\n")
    if status == "429":
        raise ApiUnavailableError(
            api_error_message(body, status),
            fallback_notice="Mistral API rate limit reached",
        )
    if status != "200":
        raise TranscriptionError(api_error_message(body, status))

    try:
        return json.loads(body).get("text", "").strip()
    except ValueError:
        raise TranscriptionError("Unexpected response from the Voxtral API")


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

    # ydotool 0.1.x (the version packaged by Ubuntu) expects key names like
    # "shift+insert". Feeding it code:value pairs makes it type garbage keys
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


TEXT_TYPES = ("UTF8_STRING", "TEXT", "STRING")


def pick_clipboard_type(types):
    """The type to save: None for text, else an image or the first type offered.

    wl-copy serves a single type, so a copied image comes back as PNG when
    offered, and other content (files, rich data) as its first type.
    """
    if any(mime.startswith("text/") or mime in TEXT_TYPES for mime in types):
        return None
    images = [mime for mime in types if mime.startswith("image/")]
    if "image/png" in images:
        return "image/png"
    if images:
        return images[0]
    return types[0]


def get_clipboard(is_primary=False):
    """Return (type, contents) of the buffer, type None for text, or None if empty."""
    paste = ["wl-paste", "--primary"] if is_primary else ["wl-paste"]
    listed = subprocess.run(
        [*paste, "--list-types"], capture_output=True, text=True
    )
    types = listed.stdout.split()
    if listed.returncode != 0 or not types:
        return None

    mime = pick_clipboard_type(types)
    # Binary content must come back byte for byte: no type guess, no newline trim
    command = [*paste, "--no-newline"] if mime is None else [*paste, "--type", mime]
    previous = subprocess.run(command, capture_output=True)
    if previous.returncode != 0:
        return None
    return mime, previous.stdout


def copy_to_buffer(saved, is_primary):
    mime, contents = saved
    command = ["wl-copy"]
    if is_primary:
        command.append("--primary")
    if mime is not None:
        command += ["--type", mime]
    subprocess.run([*command, "--"], input=contents, check=False)


def restore_clipboard(clipboard, primary):
    # Give the focused app time to read the transcript before restoring
    time.sleep(1.0)
    if clipboard is not None:
        copy_to_buffer(clipboard, is_primary=False)
    if primary is not None:
        copy_to_buffer(primary, is_primary=True)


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


def acquire_lock():
    try:
        age = time.time() - LOCK_FILE.stat().st_mtime
        if age > LOCK_STALE_SECONDS:
            LOCK_FILE.unlink(missing_ok=True)
    except OSError:
        pass

    try:
        fd = os.open(LOCK_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
        return True
    except FileExistsError:
        return False


def stop_and_transcribe(config):
    if not acquire_lock():
        # The extension already shows the "Transcribing" bubble
        return

    wav_path = None
    try:
        wav_path = stop_recorder()
        reason = skip_reason(wav_path, config)
        if reason is not None:
            notify(reason)
            return

        text = transcribe_with_engine(config, wav_path)
        if not text:
            notify("No speech detected")
            return

        should_restore = config["RESTORE_CLIPBOARD"].lower() == "true"
        previous_clipboard = get_clipboard() if should_restore else None
        previous_primary = get_clipboard(is_primary=True) if should_restore else None

        if not inject_text(text, config):
            return

        # The pasted text appearing at the cursor is the success feedback
        if previous_clipboard is not None or previous_primary is not None:
            restore_clipboard(previous_clipboard, previous_primary)
    except TranscriptionError as error:
        notify(str(error), urgency="critical")
    finally:
        LOCK_FILE.unlink(missing_ok=True)
        if wav_path is not None:
            wav_path.unlink(missing_ok=True)


def main():
    RUNTIME_DIR.mkdir(parents=True, exist_ok=True)
    config = load_config()
    config["ENGINE"] = read_engine()
    is_local = config["ENGINE"] in LOCAL_ENGINES
    config["SHOULD_FALLBACK"] = not is_local and read_setting("local-fallback") == "true"
    # The local engine and the fallback each have their own memory setting
    if is_local:
        config["KEEP_LOCAL_LOADED"] = read_setting("local-keep-loaded") == "true"
    else:
        config["KEEP_LOCAL_LOADED"] = (
            config["SHOULD_FALLBACK"] and read_setting("fallback-keep-loaded") == "true"
        )
    config["MISTRAL_API_KEY"] = "" if is_local else get_api_key(config)

    if config["KEEP_LOCAL_LOADED"]:
        local_engine = config["ENGINE"] if is_local else FALLBACK_ENGINE
        stop_local_servers(kept_engine=local_engine)
        # Started on the first press, the model loads while you speak
        start_local_server(local_engine)
    else:
        stop_local_servers()

    if PID_FILE.exists():
        stop_and_transcribe(config)
        return

    # The local engine needs no key
    if config["ENGINE"] == "api" and not config["MISTRAL_API_KEY"]:
        notify(
            "Missing API key, store it with: secret-tool store "
            f"--label 'Voxtral API key' service {APP_NAME}",
            urgency="critical",
        )
        sys.exit(1)

    start_recording(config)


if __name__ == "__main__":
    main()
