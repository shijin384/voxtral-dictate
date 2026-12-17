// GNOME Shell extension showing an overlay bubble while voxtral-dictate
// is recording or transcribing. It needs no IPC with the script: it watches
// the state files in $XDG_RUNTIME_DIR/voxtral-dictate.
// recorder.pid present = recording, transcribe.lock present = transcribing,
// live.txt holds the transcript received so far, shown under the bubble.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// Only the end of a long dictation is shown, the bubble must stay small
const MAX_LIVE_CHARS = 280;

export default class VoxtralDictateExtension extends Extension {
    enable() {
        this._bubble = null;
        this._dot = null;
        this._label = null;
        this._liveText = null;
        this._idleId = 0;

        const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') ?? '/tmp';
        const stateDirPath = `${runtimeDir}/voxtral-dictate`;
        // The directory must exist before the monitor starts, otherwise
        // events fired after its creation would be missed
        GLib.mkdir_with_parents(stateDirPath, 0o700);

        this._stateDir = Gio.File.new_for_path(stateDirPath);
        this._monitor = this._stateDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._monitorId = this._monitor.connect('changed', () => this._sync());
        this._sync();
    }

    disable() {
        if (this._monitor !== null) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
        }
        this._stateDir = null;
        this._hideBubble();
    }

    _sync() {
        const isRecording = this._stateDir.get_child('recorder.pid').query_exists(null);
        if (isRecording) {
            this._showBubble('recording', 'Recording');
            return;
        }

        const isTranscribing = this._stateDir.get_child('transcribe.lock').query_exists(null);
        if (isTranscribing) {
            this._showBubble('transcribing', 'Transcribing');
            return;
        }

        this._hideBubble();
    }

    _readLiveText() {
        try {
            const [, contents] = GLib.file_get_contents(this._stateDir.get_child('live.txt').get_path());
            const text = new TextDecoder().decode(contents).trim();
            if (text.length <= MAX_LIVE_CHARS) {
                return text;
            }
            return `…${text.slice(-MAX_LIVE_CHARS).trimStart()}`;
        } catch {
            // No transcript received yet
            return '';
        }
    }

    _createBubble() {
        this._dot = new St.Label({text: '●'});
        this._label = new St.Label();
        // Status bubble: colored dot and state name
        const statusBubble = new St.BoxLayout({
            style_class: 'voxtral-bubble',
            x_align: Clutter.ActorAlign.CENTER,
        });
        statusBubble.add_child(this._dot);
        statusBubble.add_child(this._label);

        // Second bubble right under the first one, holding the live transcript
        this._liveText = new St.Label({
            style_class: 'voxtral-live-bubble',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._liveText.clutter_text.line_wrap = true;
        this._liveText.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._liveText.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        // Invisible container stacking both bubbles vertically. A plain widget
        // with a vertical layout works on every supported GNOME version,
        // St.BoxLayout changed its orientation API in 48
        const layout = new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        // Gap between the two bubbles, in pixels
        layout.spacing = 8;
        this._bubble = new St.Widget({layout_manager: layout});
        this._bubble.add_child(statusBubble);
        this._bubble.add_child(this._liveText);
        // Not part of the input region: clicks pass through the bubbles
        Main.layoutManager.addTopChrome(this._bubble, {affectsInputRegion: false});
    }

    _showBubble(state, text) {
        if (this._bubble === null) {
            this._createBubble();
        }

        const liveText = this._readLiveText();
        this._liveText.text = liveText;
        this._liveText.visible = liveText !== '';

        this._label.text = text;
        this._dot.style_class = `voxtral-dot-${state}`;
        this._positionBubble();
    }

    _positionBubble() {
        // Wait one layout cycle so the bubble width is known before centering
        if (this._idleId !== 0) {
            GLib.source_remove(this._idleId);
        }
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            if (this._bubble === null) {
                return GLib.SOURCE_REMOVE;
            }
            const monitor = Main.layoutManager.primaryMonitor;
            const x = monitor.x + Math.floor((monitor.width - this._bubble.width) / 2);
            const y = monitor.y + Math.floor(monitor.height * 0.08);
            this._bubble.set_position(x, y);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideBubble() {
        if (this._idleId !== 0) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        if (this._bubble !== null) {
            Main.layoutManager.removeChrome(this._bubble);
            this._bubble.destroy();
            this._bubble = null;
            this._dot = null;
            this._label = null;
            this._liveText = null;
        }
    }
}
