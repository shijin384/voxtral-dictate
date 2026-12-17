#!/usr/bin/env python3
"""Offline transcription with local models (Parakeet).

Runs with the Python of the local model virtualenv (see setup-local-model.sh),
called by voxtral_dictate.py. Two modes:

- local_transcriber.py <engine> <models_dir> <wav> [language]
  Loads the model, prints the transcript on stdout and exits.
- local_transcriber.py --serve <engine> <models_dir> <socket_path>
  Keeps the model in memory and answers on a Unix socket. Each request is
  one JSON line ({"wav": path, "language": code or ""}), answered with one
  JSON line ({"text": ...} or {"error": ...}). "quit" stops the server.

The language is an ISO code (ex: fr), empty means auto-detect. Engines that
detect it on their own (Parakeet) ignore it.

To add an engine, write a loader returning a transcribe(samples, language)
function
and register it in LOADERS, then list it in voxtral_dictate.py and prefs.js.
"""

import json
import os
import socket
import sys
from pathlib import Path

import numpy as np
import sherpa_onnx

SAMPLE_RATE = 16000
WAV_HEADER_BYTES = 44
PARAKEET_MODEL = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"
# Half the cores: physical cores, the rest are hyperthreads
THREADS = max(1, (os.cpu_count() or 2) // 2)


def load_samples(wav_path):
    # Raw read after the header: arecord stopped by a signal may leave sizes
    # in the header that do not match the data
    audio = wav_path.read_bytes()[WAV_HEADER_BYTES:]
    audio = audio[:len(audio) - len(audio) % 2]
    return np.frombuffer(audio, dtype="<i2").astype(np.float32) / 32768


def load_parakeet(models_dir):
    model_dir = models_dir / PARAKEET_MODEL
    recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(model_dir / "encoder.int8.onnx"),
        decoder=str(model_dir / "decoder.int8.onnx"),
        joiner=str(model_dir / "joiner.int8.onnx"),
        tokens=str(model_dir / "tokens.txt"),
        model_type="nemo_transducer",
        decoding_method="greedy_search",
        num_threads=THREADS,
    )

    def transcribe(samples, _language):
        stream = recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, samples)
        recognizer.decode_stream(stream)
        return stream.result.text.strip()

    return transcribe


LOADERS = {
    "parakeet": load_parakeet,
}


def is_server_alive(socket_path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        try:
            probe.connect(str(socket_path))
        except OSError:
            return False
    return True


def read_request(connection):
    data = b""
    while not data.endswith(b"\n"):
        chunk = connection.recv(4096)
        if not chunk:
            break
        data += chunk
    return data.decode(errors="replace").strip()


def handle_request(transcribe, request):
    """Return the JSON reply for one request line."""
    try:
        payload = json.loads(request)
        samples = load_samples(Path(payload["wav"]))
        return {"text": transcribe(samples, payload.get("language", ""))}
    except Exception as error:
        # The server must survive a bad file, the client gets the reason
        return {"error": str(error)[:200]}


def serve(transcriber_loader, socket_path):
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    # Binding before loading the model makes the server single instance:
    # a second one started meanwhile finds the socket taken and exits
    try:
        server.bind(str(socket_path))
    except OSError:
        if is_server_alive(socket_path):
            return
        # Leftover socket of a server that crashed
        socket_path.unlink(missing_ok=True)
        server.bind(str(socket_path))
    os.chmod(socket_path, 0o600)
    # Clients connecting while the model loads wait in the backlog
    server.listen(8)

    try:
        transcribe = transcriber_loader()
        while True:
            connection, _ = server.accept()
            with connection:
                request = read_request(connection)
                if request == "quit":
                    return
                # Empty requests are liveness probes
                if request == "":
                    continue
                reply = handle_request(transcribe, request)
                connection.sendall((json.dumps(reply) + "\n").encode())
    finally:
        server.close()
        socket_path.unlink(missing_ok=True)


def main():
    is_server = sys.argv[1] == "--serve"
    arguments = sys.argv[2:] if is_server else sys.argv[1:]
    engine, models_dir, target = arguments[0], Path(arguments[1]), Path(arguments[2])
    language = arguments[3] if len(arguments) > 3 else ""
    if engine not in LOADERS:
        sys.exit(f"Unknown local engine: {engine}")

    if is_server:
        serve(lambda: LOADERS[engine](models_dir), target)
        return

    transcribe = LOADERS[engine](models_dir)
    print(transcribe(load_samples(target), language))


if __name__ == "__main__":
    main()
