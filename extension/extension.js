// GNOME Shell extension showing an overlay bubble while voxtral-dictate
// is recording or transcribing. It needs no IPC with the script: it watches
// the state files in $XDG_RUNTIME_DIR/voxtral-dictate.
// recorder.pid present = recording, transcribe.lock present = transcribing.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class VoxtralDictateExtension extends Extension {
    enable() {
        this._bubble = null;
        this._dot = null;
        this._label = null;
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

    _showBubble(state, text) {
        if (this._bubble === null) {
            this._dot = new St.Label({text: '●'});
            this._label = new St.Label({text});
            this._bubble = new St.BoxLayout({style_class: 'voxtral-bubble'});
            this._bubble.add_child(this._dot);
            this._bubble.add_child(this._label);
            // Not part of the input region: clicks pass through the bubble
            Main.layoutManager.addTopChrome(this._bubble, {affectsInputRegion: false});
        }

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
        }
    }
}
