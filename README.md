# voxtral-dictate

Voice transcript to text everywhere on your Linux, powered by [Voxtral](https://mistral.ai/news/voxtral) (Mistral AI).

Press a shortcut (default `Alt+T`) in any app (terminal, editor, browser...), speak, press it again: your words are transcribed and pasted at the cursor. If text was selected, it gets replaced by the transcript.

Built for **Ubuntu with GNOME on Wayland**.

## How it works

```
Alt+T (1st press)  ->  arecord starts capturing the mic
Alt+T (2nd press)  ->  recording stops
                       -> audio sent to the Voxtral transcription API
                       -> transcript copied to the clipboard
                       -> ydotool simulates a paste keystroke (Shift+Insert)
```

- The shortcut is a GNOME custom keybinding (the only reliable global hotkey mechanism on Wayland)
- A GNOME Shell extension (in `extension/`) shows an overlay bubble while recording (red dot) and transcribing (yellow dot). It watches the state files in the runtime dir, no IPC needed
- Pasting over a selection replaces it, so selection replacement comes for free
- Your previous clipboard content is restored after the paste
- Audio is stored in `$XDG_RUNTIME_DIR` (tmpfs), so it never touches the disk

## Requirements

- Ubuntu with GNOME on Wayland (tested on Ubuntu 24.04 and 26.04)
- A [Mistral API key](https://console.mistral.ai/) (the transcription runs on their Voxtral models)
- A microphone

## Installation

1. Clone the repo and run the setup script:

   ```bash
   git clone https://github.com/shijin384/voxtral-dictate.git
   cd voxtral-dictate
   ./setup.sh            # default shortcut: Alt+T
   ./setup.sh '<Super>d' # or pick another shortcut
   ```

   The script installs the required packages (`ydotool`, plus `ydotoold` on releases that still package it separately, `wl-clipboard`, `alsa-utils`, `libnotify-bin`, `curl`), sets up `/dev/uinput` permissions and the ydotool daemon user service (the packaged `ydotool.service` when it exists, as on Ubuntu 26.04), prompts for your Mistral API key (stored in `~/.config/voxtral-dictate/config`), installs the GNOME Shell indicator extension, and registers the GNOME shortcut. Both ydotool CLIs are supported and detected at runtime: 0.1.x (Ubuntu 24.04, key names) and 1.0+ (Ubuntu 26.04, raw key codes).

2. **Log out and back in** once. This is needed for two things: the `input` group membership (without it ydotool cannot paste) and GNOME Shell discovering the new extension.

3. Enable the overlay indicator:

   ```bash
   gnome-extensions enable voxtral-dictate@iles
   ```

## Usage

1. Put your cursor where you want the text (any app: editor, browser, terminal...)
2. Press `Alt+T`, a bubble with a red dot appears: speak
3. Press `Alt+T` again: the bubble turns yellow while Voxtral transcribes, then your words are pasted at the cursor
4. If you had text selected, it is replaced by the transcript

Recordings shorter than half a second (accidental presses) or without speech are not sent to the API, so they cost nothing.

If something goes wrong (no key, network error, mic busy...), a desktop notification explains it. The transcript always ends up in your clipboard, so worst case you can paste it manually.

## Local transcription (optional)

Instead of the Mistral API, the transcription can run on your computer with [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (NVIDIA, multilingual) through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). It works offline, costs nothing and has no rate limit, at the price of slightly lower accuracy. It runs on the CPU, no GPU needed.

```bash
./setup-local-model.sh
```

It creates a Python environment and downloads the model (about 500 MB) in `~/.local/share/voxtral-dictate`. Then pick "Local" as the engine in the settings window.

By default each transcription loads the model first, so expect about 3 seconds for a short sentence. Turn on "Keep the model in memory" in the settings window for near instant transcriptions (about 0.3 seconds), at the cost of about 1.1 GB of RAM. The model server then starts on your first dictation and loads while you speak. Turning the option off frees the memory right away.

## Settings window

```bash
gnome-extensions prefs voxtral-dictate@iles
```

Or open the "Extensions" app and click the settings button of Voxtral Dictate Indicator. From there you can:

- Choose the transcription engine: the Mistral API or the local model, and whether the local model stays in memory
- With the API engine, switch to the local model automatically when the Mistral API is unavailable (rate limit reached or no internet). A notification tells you when it happens. The local model can stay in memory for an instant fallback, at the cost of about 1.1 GB of RAM
- Replace the Mistral API key. It is written to the GNOME keyring and never displayed
- Change the bubble text color, background color and position. Turn on "Preview" to see the bubble while you tweak it, changes apply right away

## Configuration

`~/.config/voxtral-dictate/config`:

The API key lives in the **GNOME keyring** (encrypted at rest, unlocked with your session), never in a plaintext file. To change it:

```bash
secret-tool store --label "Voxtral API key" service voxtral-dictate
```

You can also view or delete it in the "Passwords and Keys" (Seahorse) app, in the login keyring, labeled "Voxtral API key".

| Key | Default | Description |
|-----|---------|-------------|
| `MISTRAL_API_KEY` | | Plaintext fallback, only used when no key is in the keyring |
| `MODEL` | `voxtral-mini-latest` | `voxtral-small-latest` for higher accuracy |
| `LANGUAGE` | auto-detect | Force a language with an ISO code (ex: `fr`) |
| `MAX_DURATION_SECONDS` | `300` | Recording safety cap |
| `RESTORE_CLIPBOARD` | `true` | Restore the previous clipboard after pasting |
| `PASTE_COMBO` | `shift+insert` | Paste keystroke, works in most terminals too. Use `ctrl+v` if an app misbehaves |
| `SPEECH_THRESHOLD` | `300` | Recordings with no audio louder than this level are not sent to the API. Raise it if background noise gets sent, lower it if quiet speech is skipped. `0` disables the check |

## Notes and limitations

- **Terminals**: the default `shift+insert` combo pastes the clipboard in most terminals too (gnome-terminal and other VTE-based ones), as well as in GTK, Qt, Chromium and Firefox apps. A few apps may prefer `ctrl+v`: change `PASTE_COMBO` in the config if needed. Note that xterm-style apps may paste the primary selection instead. In any case, the transcript stays in your clipboard as a fallback: paste it manually.
- **Check ydotoold** if nothing gets pasted: `systemctl --user status ydotool` (Ubuntu 26.04) or `systemctl --user status ydotoold` (Ubuntu 24.04)
- Desktop notifications are only used for errors (they bypass Do Not Disturb). Normal state feedback is the overlay bubble.
- The overlay requires the extension to be enabled: `gnome-extensions enable voxtral-dictate@iles` (a logout is needed once after installing it, GNOME Shell only scans for new extensions at startup).
