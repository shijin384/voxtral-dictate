# voxtral-dictate

Voice transcript to text everywhere on your Linux, powered by [Voxtral](https://mistral.ai/news/voxtral) (Mistral AI).

Press a shortcut (default `Alt+T`) in any app (terminal, editor, browser...), speak while your words appear live under an overlay bubble, press it again: the transcript is pasted at the cursor. If text was selected, it gets replaced by the transcript.

Built for **Ubuntu with GNOME on Wayland**.

## How it works

```
Alt+T (1st press)  ->  arecord starts capturing the mic
                       -> audio streamed to the Voxtral realtime API (WebSocket)
                       -> live transcript shown under the overlay bubble
Alt+T (2nd press)  ->  recording stops, Voxtral sends the final transcript
                       -> transcript copied to the clipboard
                       -> ydotool simulates a paste keystroke (Shift+Insert)
```

- The shortcut is a GNOME custom keybinding (the only reliable global hotkey mechanism on Wayland)
- The first press starts a process that lives for the whole recording. The second press sends it `SIGTERM`, which makes it end the audio stream and paste the result
- A GNOME Shell extension (in `extension/`) shows an overlay bubble while recording (red dot) and finalizing (yellow dot), with the live transcript under it. It watches the state files in the runtime dir, no IPC needed
- Pasting over a selection replaces it, so selection replacement comes for free
- Your previous clipboard content is restored after the paste
- Audio is streamed from memory, it never touches the disk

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

   The script installs the required packages (`ydotool`, plus `ydotoold` on releases that still package it separately, `wl-clipboard`, `alsa-utils`, `libnotify-bin`, `libsecret-tools`, `python3-websockets`), sets up `/dev/uinput` permissions and the ydotool daemon user service (the packaged `ydotool.service` when it exists, as on Ubuntu 26.04), prompts for your Mistral API key (stored in `~/.config/voxtral-dictate/config`), installs the GNOME Shell indicator extension, and registers the GNOME shortcut. Both ydotool CLIs are supported and detected at runtime: 0.1.x (Ubuntu 24.04, key names) and 1.0+ (Ubuntu 26.04, raw key codes).

2. **Log out and back in** once. This is needed for two things: the `input` group membership (without it ydotool cannot paste) and GNOME Shell discovering the new extension.

3. Enable the overlay indicator:

   ```bash
   gnome-extensions enable voxtral-dictate@iles
   ```

## Usage

1. Put your cursor where you want the text (any app: editor, browser, terminal...)
2. Press `Alt+T`, a bubble with a red dot appears: speak, your words show up under it as you talk
3. Press `Alt+T` again: the bubble briefly turns yellow while Voxtral finalizes, then your words are pasted at the cursor
4. If you had text selected, it is replaced by the transcript

If something goes wrong (no key, network error, mic busy...), a desktop notification explains it. The transcript always ends up in your clipboard, so worst case you can paste it manually.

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
| `REALTIME_MODEL` | `voxtral-mini-transcribe-realtime-3` | Voxtral realtime transcription model |
| `STREAMING_DELAY_MS` | `480` | Live transcript delay. Lower is faster but less accurate (multiple of 80, from 80 to 1200) |
| `LANGUAGE` | auto-detect | Force a language with an ISO code (ex: `fr`) |
| `MAX_DURATION_SECONDS` | `300` | Recording safety cap |
| `RESTORE_CLIPBOARD` | `true` | Restore the previous clipboard after pasting |
| `PASTE_COMBO` | `shift+insert` | Paste keystroke, works in most terminals too. Use `ctrl+v` if an app misbehaves |

## Notes and limitations

- **Terminals**: the default `shift+insert` combo pastes the clipboard in most terminals too (gnome-terminal and other VTE-based ones), as well as in GTK, Qt, Chromium and Firefox apps. A few apps may prefer `ctrl+v`: change `PASTE_COMBO` in the config if needed. Note that xterm-style apps may paste the primary selection instead. In any case, the transcript stays in your clipboard as a fallback: paste it manually.
- **Check ydotoold** if nothing gets pasted: `systemctl --user status ydotool` (Ubuntu 26.04) or `systemctl --user status ydotoold` (Ubuntu 24.04)
- Desktop notifications are only used for errors (they bypass Do Not Disturb). Normal state feedback is the overlay bubble.
- The overlay requires the extension to be enabled: `gnome-extensions enable voxtral-dictate@iles` (a logout is needed once after installing it, GNOME Shell only scans for new extensions at startup).
