# voxtral-dictate

Voice transcript to text everywhere on your Linux, powered by [Voxtral](https://mistral.ai/news/voxtral) (Mistral AI), with an optional offline engine.

Press a shortcut (default `Alt+T`) in any app (terminal, editor, browser...), speak, press it again: your words are transcribed and pasted at the cursor. If text was selected, it gets replaced by the transcript.

Built for **Ubuntu with GNOME on Wayland**.

## Features

- Dictation in any app, pasted at the cursor, replacing the selection if there is one
- Two transcription engines: **Voxtral** through the Mistral API (best accuracy) or **Parakeet** running offline on your computer (free, no rate limit)
- Automatic switch to Parakeet when the Mistral API is rate limited or unreachable
- An overlay bubble showing the recording and transcribing states, with customizable colors, opacity and position
- A settings window for the engine, the API key and the bubble look
- Accidental presses and silent recordings are skipped, so they cost nothing
- The API key is stored in the GNOME keyring, never in plain text

## How it works

```
Alt+T (1st press)  ->  arecord starts capturing the mic
Alt+T (2nd press)  ->  recording stops
                       -> audio transcribed by Voxtral (Mistral API) or Parakeet (local)
                       -> transcript copied to the clipboard
                       -> ydotool simulates a paste keystroke (Shift+Insert)
```

- The shortcut is a GNOME custom keybinding (the only reliable global hotkey mechanism on Wayland)
- A GNOME Shell extension (in `extension/`) shows an overlay bubble while recording (red dot) and transcribing (yellow dot). It watches the state files in the runtime dir, no IPC needed. It also provides the settings window
- Pasting over a selection replaces it, so selection replacement comes for free
- Your previous clipboard content is restored after the paste
- Audio is stored in `$XDG_RUNTIME_DIR` (tmpfs), so it never touches the disk

## Requirements

- Ubuntu with GNOME on Wayland (tested on Ubuntu 24.04 and 26.04)
- A microphone
- A [Mistral API key](https://console.mistral.ai/) to use Voxtral. Not needed if you only use the local engine

## Installation

1. Clone the repo and run the setup script:

   ```bash
   git clone https://github.com/shijin384/voxtral-dictate.git
   cd voxtral-dictate
   ./setup.sh            # default shortcut: Alt+T
   ./setup.sh '<Super>d' # or pick another shortcut
   ```

   The script:
   - installs the required packages (`ydotool`, plus `ydotoold` on releases that still package it separately, `wl-clipboard`, `alsa-utils`, `libnotify-bin`, `curl`, `libsecret-tools`)
   - sets up `/dev/uinput` permissions and the ydotool daemon user service (the packaged `ydotool.service` when it exists, as on Ubuntu 26.04)
   - prompts for your Mistral API key and stores it in the GNOME keyring (leave it empty to skip)
   - writes the config file, installs the GNOME Shell extension and its settings, and registers the shortcut

   Both ydotool CLIs are supported and detected at runtime: 0.1.x (Ubuntu 24.04, key names) and 1.0+ (Ubuntu 26.04, raw key codes).

2. Optionally, install the local engine (see [Local transcription](#local-transcription)):

   ```bash
   ./setup-local-model.sh
   ```

3. **Log out and back in** once. This is needed for two things: the `input` group membership (without it ydotool cannot paste) and GNOME Shell discovering the new extension.

4. Enable the extension:

   ```bash
   gnome-extensions enable voxtral-dictate@iles
   ```

## Usage

1. Put your cursor where you want the text (any app: editor, browser, terminal...)
2. Press `Alt+T`, a bubble with a red dot appears: speak
3. Press `Alt+T` again: the bubble turns yellow during the transcription, then your words are pasted at the cursor
4. If you had text selected, it is replaced by the transcript

Recordings shorter than half a second (accidental presses) or without speech are not transcribed, so they never use your API quota.

If something goes wrong (no key, network error, mic busy...), a desktop notification explains it. The transcript always ends up in your clipboard, so worst case you can paste it manually.

## Settings window

```bash
gnome-extensions prefs voxtral-dictate@iles
```

Or open the "Extensions" app and click the settings button of Voxtral Dictate Indicator. Changes apply right away, no logout needed.

- **Transcription**
  - Engine: "Mistral API (Voxtral)" or "Parakeet (local, offline)"
  - With the API engine: use Parakeet when the API is unavailable (rate limit reached or no internet), and whether Parakeet stays in memory for that fallback
  - With the Parakeet engine: whether the model stays in memory
- **Mistral API**: replace the API key. It is written to the GNOME keyring and never displayed
- **Bubble**: text color, background color, background opacity and position. Turn on "Preview" to see the bubble while you tweak it

## Local transcription

[Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (NVIDIA, multilingual, detects the language on its own) runs on the CPU through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), no GPU needed. It works offline, costs nothing and has no rate limit, at the price of slightly lower accuracy than Voxtral. Proper names are its weak spot.

```bash
./setup-local-model.sh
```

It creates a Python environment and downloads the model (about 500 MB) in `~/.local/share/voxtral-dictate`. Then use it in the settings window, either as the engine or as the fallback of the API.

**Memory**: by default each transcription loads the model first, so expect about 3 seconds for a short sentence. With "keep in memory" turned on, a transcription takes about 0.3 seconds, and the model uses about 1.1 GB of RAM. The model server starts on your first dictation and loads while you speak. Turning the option off frees the memory right away.

**Fallback**: with the API engine and the fallback turned on, a dictation that hits the Mistral rate limit (HTTP 429) or cannot reach the API is transcribed by Parakeet instead of failing. A notification tells you when it happens. Other API errors are reported as usual.

Other local engines can be plugged in: write a loader in `local_transcriber.py`, then list the engine in `voxtral_dictate.py` and `extension/prefs.js`. Whisper, Qwen3-ASR, Cohere Transcribe and Voxtral Mini 3B were tried on a laptop CPU (Ryzen 7 5700U): all were several times slower than Parakeet (from 7 seconds to over a minute for a 20 seconds dictation), and Cohere also needs the language to be set.

## API key

The API key lives in the **GNOME keyring** (encrypted at rest, unlocked with your session), never in a plaintext file. Change it from the settings window, or with:

```bash
secret-tool store --label "Voxtral API key" service voxtral-dictate
```

You can also view or delete it in the "Passwords and Keys" (Seahorse) app, in the login keyring, labeled "Voxtral API key".

## Configuration file

Less common options live in `~/.config/voxtral-dictate/config`:

| Key | Default | Description |
|-----|---------|-------------|
| `MISTRAL_API_KEY` | | Plaintext fallback, only used when no key is in the keyring |
| `MODEL` | `voxtral-mini-latest` | Voxtral model of the API engine. `voxtral-small-latest` for higher accuracy |
| `LANGUAGE` | auto-detect | Force a language with an ISO code (ex: `fr`). Used by the API engine, Parakeet always detects the language |
| `MAX_DURATION_SECONDS` | `300` | Recording safety cap |
| `RESTORE_CLIPBOARD` | `true` | Restore the previous clipboard after pasting |
| `PASTE_COMBO` | `shift+insert` | Paste keystroke, works in most terminals too. Use `ctrl+v` if an app misbehaves |
| `SPEECH_THRESHOLD` | `300` | Recordings with no audio louder than this level are not transcribed. Raise it if background noise gets through, lower it if quiet speech is skipped. `0` disables the check |

## Project layout

| Path | Role |
|------|------|
| `voxtral_dictate.py` | The script bound to the shortcut: records, transcribes, pastes |
| `local_transcriber.py` | Local engines (Parakeet), run with the Python environment of `setup-local-model.sh` |
| `extension/` | GNOME Shell extension: overlay bubble (`extension.js`), settings window (`prefs.js`) and settings schema |
| `setup.sh` | One-time installation |
| `setup-local-model.sh` | Optional installation of the local engine |

## Notes and limitations

- **Terminals**: the default `shift+insert` combo pastes the clipboard in most terminals too (gnome-terminal and other VTE-based ones), as well as in GTK, Qt, Chromium and Firefox apps. A few apps may prefer `ctrl+v`: change `PASTE_COMBO` in the config if needed. Note that xterm-style apps may paste the primary selection instead. In any case, the transcript stays in your clipboard as a fallback: paste it manually.
- **Check ydotoold** if nothing gets pasted: `systemctl --user status ydotool` (Ubuntu 26.04) or `systemctl --user status ydotoold` (Ubuntu 24.04)
- Desktop notifications are only used for errors and for the local fallback. Normal state feedback is the overlay bubble.
- The bubble requires the extension to be enabled: `gnome-extensions enable voxtral-dictate@iles`. GNOME Shell only loads extension code at login, so after updating `extension/extension.js` (and reinstalling it with `setup.sh`), log out and back in.
