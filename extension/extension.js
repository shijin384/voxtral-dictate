// GNOME Shell extension showing an overlay bubble while voxtral-dictate
// is recording or transcribing. It needs no IPC with the script: it watches
// the state files in $XDG_RUNTIME_DIR/voxtral-dictate.
// recorder.pid present = recording, transcribe.lock present = transcribing.
// Colors and position come from the extension settings (see prefs.js).
// An optional user stylesheet, outside the repo, can replace the colors.
// The optional liquid glass effect (glass/) refracts what is behind the bubble.
// The bubble springs in and out, morphs its width when the text changes, and
// its dot breathes with the microphone level (motion.js).

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {watchStage} from './glass/capture.js';
import {LiquidGlassEffect} from './glass/effect.js';
import {BubbleMotion} from './motion.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.voxtral-dictate';
// User stylesheet loaded when "Custom style" is on. It styles the
// .voxtral-bubble-custom class instead of .voxtral-bubble
const CUSTOM_STYLE_PATH = GLib.build_filenamev([
    GLib.get_user_config_dir(), 'voxtral-dictate', 'bubble.css',
]);
// Distance between the bubble and the monitor edges, as a share of its size
const VERTICAL_MARGIN = 0.08;
const HORIZONTAL_MARGIN = 0.03;
const APPEAR_MS = 420;
const LEAVE_MS = 200;
const MORPH_MS = 320;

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
        this._motion = null;
        this._glassEffect = null;
        this._isMorphing = false;
        // Bubbles fading out, kept to destroy them if disabled meanwhile
        this._leavingBubbles = new Set();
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

        // The glass needs to know which view is painting, only while enabled
        this._glassShader = this._loadGlassShader();
        this._stageIds = [];
        this._glassSettingId = this._settings.connect('changed::liquid-glass', () => {
            this._syncGlassWatch();
            // Rebuild the bubble with or without the effect
            this._hideBubble();
            this._sync();
        });
        this._syncGlassWatch();

        this._customStyle = Gio.File.new_for_path(CUSTOM_STYLE_PATH);
        this._isCustomStyleLoaded = false;
        this._customStyleSettingId = this._settings.connect(
            'changed::custom-style', () => this._reloadCustomStyle());
        // Editing the stylesheet restyles the bubble right away
        this._customStyleMonitor = this._customStyle.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._customStyleMonitorId = this._customStyleMonitor.connect(
            'changed', () => this._reloadCustomStyle());
        // A shell theme change drops the stylesheets loaded in the old theme
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeId = this._themeContext.connect('changed', () => this._restoreCustomStyle());

        const runtimeDir = GLib.getenv('XDG_RUNTIME_DIR') ?? '/tmp';
        const stateDirPath = `${runtimeDir}/voxtral-dictate`;
        // The directory must exist before the monitor starts, otherwise
        // events fired after its creation would be missed
        GLib.mkdir_with_parents(stateDirPath, 0o700);

        this._stateDir = Gio.File.new_for_path(stateDirPath);
        this._monitor = this._stateDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._monitorId = this._monitor.connect('changed', () => this._sync());
        // Last: it shows the bubble, which needs the state dir set up above
        this._reloadCustomStyle();
    }

    disable() {
        if (this._monitor !== null) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
        }
        this._stateDir = null;
        this._customStyleMonitor.disconnect(this._customStyleMonitorId);
        this._customStyleMonitor.cancel();
        this._customStyleMonitor = null;
        // Before the theme context goes: unloading the stylesheet needs it
        this._unloadCustomStyle();
        this._customStyle = null;
        this._themeContext.disconnect(this._themeId);
        this._themeContext = null;
        if (this._settings !== null) {
            this._settings.disconnect(this._settingsId);
            this._settings.disconnect(this._customStyleSettingId);
            this._settings.disconnect(this._glassSettingId);
            this._settings = null;
        }
        Main.layoutManager.disconnect(this._monitorsChangedId);
        this._hideBubble();
        for (const bubble of [...this._leavingBubbles]) {
            this._destroyBubble(bubble);
        }
        this._unwatchStage();
        this._glassShader = null;
    }

    _loadGlassShader() {
        try {
            const [, contents] = this.dir.get_child('glass/glass.frag').load_contents(null);
            return new TextDecoder().decode(contents);
        } catch (error) {
            console.warn(`voxtral-dictate: could not read the glass shader: ${error.message}`);
            return null;
        }
    }

    _isGlassEnabled() {
        return this._glassShader !== null && this._settings.get_boolean('liquid-glass');
    }

    _syncGlassWatch() {
        if (!this._isGlassEnabled()) {
            this._unwatchStage();
            return;
        }
        if (this._stageIds.length === 0) {
            this._stageIds = watchStage();
        }
    }

    _unwatchStage() {
        for (const id of this._stageIds) {
            global.stage.disconnect(id);
        }
        this._stageIds = [];
    }

    _unloadCustomStyle() {
        if (!this._isCustomStyleLoaded) {
            return;
        }
        this._themeContext.get_theme().unload_stylesheet(this._customStyle);
        this._isCustomStyleLoaded = false;
    }

    _reloadCustomStyle() {
        // Unload first so an edited file is read again
        this._unloadCustomStyle();
        const shouldUseCustomStyle = this._settings.get_boolean('custom-style')
            && this._customStyle.query_exists(null);
        if (shouldUseCustomStyle) {
            try {
                this._themeContext.get_theme().load_stylesheet(this._customStyle);
                this._isCustomStyleLoaded = true;
            } catch (error) {
                console.warn(`voxtral-dictate: invalid ${CUSTOM_STYLE_PATH}: ${error.message}`);
            }
        }
        // Existing actors keep their old style, rebuild the bubble
        this._hideBubble();
        this._sync();
    }

    _restoreCustomStyle() {
        if (!this._isCustomStyleLoaded) {
            return;
        }
        // Loading a stylesheet also emits 'changed', only reload when the
        // current theme really lost it, otherwise this would loop
        const loadedStyles = this._themeContext.get_theme().get_custom_stylesheets();
        const isStillLoaded = loadedStyles.some(file => file.equal(this._customStyle));
        if (isStillLoaded) {
            return;
        }
        this._isCustomStyleLoaded = false;
        this._reloadCustomStyle();
    }

    _sync() {
        const isRecording = this._stateDir.get_child('recorder.pid').query_exists(null);
        if (isRecording) {
            this._showBubble({state: 'recording', text: 'Recording', wavPath: this._readWavPath()});
            return;
        }

        const isTranscribing = this._stateDir.get_child('transcribe.lock').query_exists(null);
        if (isTranscribing) {
            this._showBubble({state: 'transcribing', text: 'Transcribing', wavPath: null});
            return;
        }

        // Shown by the preferences window to try colors and position
        const isPreviewing = this._settings.get_boolean('show-preview');
        if (isPreviewing) {
            this._showBubble({state: 'recording', text: 'Preview', wavPath: null});
            return;
        }

        this._dismissBubble();
    }

    /* The wav being recorded, second line of recorder.pid, for the mic level */
    _readWavPath() {
        try {
            const [, contents] = this._stateDir.get_child('recorder.pid').load_contents(null);
            const wavPath = new TextDecoder().decode(contents).split('\n')[1]?.trim() ?? '';
            return wavPath === '' ? null : wavPath;
        } catch {
            return null;
        }
    }

    _createBubble(text) {
        const isGlass = this._isGlassEnabled();
        // The glass gets a glossy round gem, the other styles keep the text dot
        this._dot = isGlass
            ? new St.Widget({y_align: Clutter.ActorAlign.CENTER})
            : new St.Label({text: '●'});
        this._label = new St.Label({text, y_align: Clutter.ActorAlign.CENTER});
        this._bubble = new St.BoxLayout();
        this._glassEffect = isGlass ? new LiquidGlassEffect(this._glassShader) : null;
        if (this._glassEffect !== null) {
            this._bubble.add_effect(this._glassEffect);
        }
        this._bubble.add_child(this._dot);
        this._bubble.add_child(this._label);
        // Clicks pass through: the bubble is not reactive. No
        // affectsInputRegion param, GNOME 50 rejects it as unknown
        Main.layoutManager.addTopChrome(this._bubble);
        this._bubble.connect('notify::width', () => this._onBubbleWidthChanged());
        this._motion = new BubbleMotion({
            bubble: this._bubble,
            dot: this._dot,
            glassEffect: this._glassEffect,
        });

        // Springs in from the center, overshooting a little
        this._bubble.set_pivot_point(0.5, 0.5);
        this._bubble.opacity = 0;
        this._bubble.set_scale(0.6, 0.6);
        this._bubble.ease({
            scale_x: 1,
            scale_y: 1,
            duration: APPEAR_MS,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
        // Apart: an overshoot past 255 would wrap the opacity around
        this._bubble.ease({
            opacity: 255,
            duration: APPEAR_MS / 2,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _showBubble({state, text, wavPath}) {
        if (this._bubble === null) {
            this._createBubble(text);
        }

        this._setLabelText(text);
        this._motion.setState({state, wavPath});
        const isGlass = this._glassEffect !== null;
        this._dot.style_class = isGlass
            ? `voxtral-gem voxtral-gem-${state}`
            : `voxtral-dot-${state}`;
        if (isGlass) {
            // The glass is the background, the stylesheet only lays out the text
            this._bubble.style_class = 'voxtral-bubble-glass';
            this._bubble.set_style(null);
            this._positionBubble();
            return;
        }
        if (this._isCustomStyleLoaded) {
            // The user stylesheet takes over the colors of the settings
            this._bubble.style_class = 'voxtral-bubble-custom';
            this._bubble.set_style(null);
            this._positionBubble();
            return;
        }

        this._bubble.style_class = 'voxtral-bubble';
        // Inline style overrides the stylesheet. The dot keeps its own color
        const textColor = this._settings.get_string('text-color');
        const backgroundColor = buildBackgroundColor({
            color: this._settings.get_string('background-color'),
            opacityPercent: this._settings.get_int('background-opacity'),
        });
        this._bubble.set_style(`color: ${textColor}; background-color: ${backgroundColor};`);
        this._positionBubble();
    }

    /* Changes the text, the bubble width easing to the new size */
    _setLabelText(text) {
        if (this._label.text === text) {
            return;
        }
        const bubble = this._bubble;
        const oldWidth = bubble.width;
        // Measure the natural width with the new text, without a fixed width
        bubble.remove_transition('width');
        bubble.set_width(-1);
        this._label.text = text;
        const [, newWidth] = bubble.get_preferred_width(-1);

        this._isMorphing = true;
        bubble.width = oldWidth;
        bubble.ease({
            width: newWidth,
            duration: MORPH_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: isFinished => {
                if (!isFinished || bubble !== this._bubble) {
                    return;
                }
                this._isMorphing = false;
                bubble.set_width(-1);
            },
        });
        // The new text fades in as the bubble makes room for it
        this._label.opacity = 0;
        this._label.ease({
            opacity: 255,
            delay: MORPH_MS / 4,
            duration: MORPH_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _onBubbleWidthChanged() {
        // While morphing the width comes from the transition, before layout:
        // place right away so a centered bubble grows from its middle
        if (this._isMorphing) {
            this._placeBubble();
            return;
        }
        // Otherwise it comes from an allocation, where moving is not allowed
        this._positionBubble();
    }

    _positionBubble() {
        // Wait one layout cycle so the bubble width is known before centering
        if (this._idleId !== 0) {
            GLib.source_remove(this._idleId);
        }
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            this._placeBubble();
            return GLib.SOURCE_REMOVE;
        });
    }

    _placeBubble() {
        if (this._bubble === null) {
            return;
        }
        const monitor = Main.layoutManager.primaryMonitor;
        // No monitor yet at shell startup, monitors-changed places the bubble
        if (monitor === null) {
            return;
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
    }

    /* Detaches the bubble from the extension state and returns it */
    _releaseBubble() {
        if (this._idleId !== 0) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        const bubble = this._bubble;
        if (this._motion !== null) {
            this._motion.destroy();
            this._motion = null;
        }
        this._bubble = null;
        this._dot = null;
        this._label = null;
        this._glassEffect = null;
        this._isMorphing = false;
        return bubble;
    }

    /* Removes the bubble at once, to rebuild it or when disabled */
    _hideBubble() {
        const bubble = this._releaseBubble();
        if (bubble !== null) {
            this._destroyBubble(bubble);
        }
    }

    /* Fades the bubble out while it shrinks a little */
    _dismissBubble() {
        const bubble = this._releaseBubble();
        if (bubble === null) {
            return;
        }
        this._leavingBubbles.add(bubble);
        bubble.ease({
            opacity: 0,
            scale_x: 0.85,
            scale_y: 0.85,
            duration: LEAVE_MS,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => this._destroyBubble(bubble),
        });
    }

    _destroyBubble(bubble) {
        this._leavingBubbles.delete(bubble);
        // Destroying stops the transitions, which calls back here once more:
        // the bubble is already out of the chrome then
        if (bubble.get_parent() === null) {
            return;
        }
        Main.layoutManager.removeChrome(bubble);
        bubble.destroy();
    }
}
