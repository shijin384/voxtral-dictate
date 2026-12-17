// GNOME Shell extension showing an overlay bubble while voxtral-dictate
// is recording or transcribing. It needs no IPC with the script: it watches
// the state files in $XDG_RUNTIME_DIR/voxtral-dictate.
// recorder.pid present = recording, transcribe.lock present = transcribing.
// Colors and position come from the extension settings (see prefs.js).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.voxtral-dictate';
// Distance between the bubble and the monitor edges, as a share of its size
const VERTICAL_MARGIN = 0.08;
const HORIZONTAL_MARGIN = 0.03;

// Turns 'rgb(r,g,b)' and the opacity setting into a CSS rgba() color. An
// older rgba() value gets its alpha replaced by the opacity setting
function buildBackgroundColor({color, opacityPercent}) {
    const match = color.match(/rgba?\(([^)]*)\)/);
    const channels = match === null ? [] : match[1].split(',').slice(0, 3);
    if (channels.length !== 3) {
        return color;
    }
    return `rgba(${channels.join(',')},${opacityPercent / 100})`;
}

function computeOffset({position, available, margin}) {
    switch (position) {
    case 'left':
    case 'top':
        return Math.floor(available * margin);
    case 'right':
    case 'bottom':
        return Math.floor(available * (1 - margin));
    default:
        return Math.floor(available / 2);
    }
}

export default class VoxtralDictateExtension extends Extension {
    enable() {
        this._bubble = null;
        this._dot = null;
        this._label = null;
        this._idleId = 0;

        // Monitors appear after enable at shell startup, and can change later
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
            if (this._bubble !== null) {
                this._positionBubble();
            }
        });

        // Settings changes restyle and move a visible bubble right away
        this._settings = this.getSettings(SETTINGS_SCHEMA);
        this._settingsId = this._settings.connect('changed', () => this._sync());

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
        if (this._settings !== null) {
            this._settings.disconnect(this._settingsId);
            this._settings = null;
        }
        Main.layoutManager.disconnect(this._monitorsChangedId);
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

        // Shown by the preferences window to try colors and position
        const isPreviewing = this._settings.get_boolean('show-preview');
        if (isPreviewing) {
            this._showBubble('recording', 'Preview');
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
            // Clicks pass through: the bubble is not reactive. No
            // affectsInputRegion param, GNOME 50 rejects it as unknown
            Main.layoutManager.addTopChrome(this._bubble);
        }

        this._label.text = text;
        this._dot.style_class = `voxtral-dot-${state}`;
        // Inline style overrides the stylesheet. The dot keeps its own color
        const textColor = this._settings.get_string('text-color');
        const backgroundColor = buildBackgroundColor({
            color: this._settings.get_string('background-color'),
            opacityPercent: this._settings.get_int('background-opacity'),
        });
        this._bubble.set_style(`color: ${textColor}; background-color: ${backgroundColor};`);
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
            // No monitor yet at shell startup, monitors-changed places the bubble
            if (monitor === null) {
                return GLib.SOURCE_REMOVE;
            }
            // The offsets are computed on the space left once the bubble is
            // placed, so it never goes past the monitor edges
            const x = monitor.x + computeOffset({
                position: this._settings.get_string('horizontal-position'),
                available: monitor.width - this._bubble.width,
                margin: HORIZONTAL_MARGIN,
            });
            const y = monitor.y + computeOffset({
                position: this._settings.get_string('vertical-position'),
                available: monitor.height - this._bubble.height,
                margin: VERTICAL_MARGIN,
            });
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
