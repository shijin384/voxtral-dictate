// Live motion of the bubble, on every frame while it is shown: the dot
// breathes, and with the liquid glass colored glows (the aurora) and the rim
// react to the voice while the light follows the pointer. Without the glass
// the dot swells with the voice instead.
// The level comes from the tail of the wav being recorded, so the dictation
// script needs no IPC for it.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

// The recorder writes 16 kHz s16le mono after a 44 byte header
const WAV_HEADER_BYTES = 44;
// 50 ms of audio
const LEVEL_WINDOW_BYTES = 1600;
const LEVEL_INTERVAL_US = 50000;
// Levels in dB of the RMS sample value. Microphones differ a lot (one
// measured 52 to 64 dB of room noise, 74 to 85 dB of speech), so the voice
// is measured above a noise floor that follows the room: it drops at once
// to a quieter reading and rises slowly, about 1 dB per second
const FLOOR_RISE_DB = 0.05;
// Above the floor: noise stays under the margin, then up to full voice
const VOICE_MARGIN_DB = 9;
const VOICE_RANGE_DB = 18;
// Per frame smoothing: the level rises fast and falls slowly, like a VU meter
const LEVEL_ATTACK = 0.55;
const LEVEL_RELEASE = 0.12;
const LIGHT_FOLLOW = 0.12;
// Light from the top left until the pointer position is known
const DEFAULT_LIGHT_ANGLE = 135;

const BREATH_PERIOD_US = {recording: 1600000, transcribing: 900000};

/* Reads the last LEVEL_WINDOW_BYTES of the wav, or null when it is not there yet */
function readWavTail(file) {
    const size = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
    // Stay on a sample boundary when the recorder is mid-write
    const offset = size - LEVEL_WINDOW_BYTES - (size % 2);
    if (offset < WAV_HEADER_BYTES) {
        return null;
    }
    const stream = file.read(null);
    try {
        stream.seek(offset, GLib.SeekType.SET, null);
        return stream.read_bytes(LEVEL_WINDOW_BYTES, null).toArray();
    } finally {
        stream.close(null);
    }
}

/* Microphone level in dB, null when it cannot be read */
function readMicDecibels(file) {
    try {
        const bytes = readWavTail(file);
        if (bytes === null || bytes.length < 2) {
            return null;
        }
        // slice() copies to a fresh buffer, aligned for 16 bit samples
        const samples = new Int16Array(bytes.slice().buffer, 0, Math.floor(bytes.length / 2));
        const sumOfSquares = samples.reduce((total, sample) => total + sample * sample, 0);
        const rms = Math.sqrt(sumOfSquares / samples.length);
        return 20 * Math.log10(Math.max(rms, 1));
    } catch {
        return null;
    }
}

/* Moves an angle in degrees toward a target along the shortest arc */
function approachAngle({current, target}) {
    const delta = ((target - current + 540) % 360) - 180;
    return current + delta * LIGHT_FOLLOW;
}

export class BubbleMotion {
    constructor({bubble, dot, glassEffect}) {
        this._bubble = bubble;
        this._dot = dot;
        this._glassEffect = glassEffect;
        this._state = 'recording';
        this._wavFile = null;
        this._targetLevel = 0;
        this._level = 0;
        this._lastLevelRead = 0;
        this._noiseFloor = null;
        this._lightAngle = null;
        this._startTime = GLib.get_monotonic_time();
        this._lastFrame = this._startTime;
        // Aurora drift phase, it runs faster with the voice
        this._auroraTime = 0;

        this._dot.set_pivot_point(0.5, 0.5);
        // Reduced motion: no breathing, the bubble stays still
        if (!St.Settings.get().enable_animations) {
            this._timeline = null;
            return;
        }
        // Bound to the bubble, so it follows its frame clock and stops with it
        this._timeline = new Clutter.Timeline({actor: bubble, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', () => this._onFrame());
        this._timeline.start();
    }

    setState({state, wavPath}) {
        this._state = state;
        const isSameWav = wavPath !== null && this._wavFile?.get_path() === wavPath;
        if (isSameWav) {
            return;
        }
        this._wavFile = wavPath === null ? null : Gio.File.new_for_path(wavPath);
        this._targetLevel = 0;
        this._noiseFloor = null;
    }

    destroy() {
        if (this._timeline !== null) {
            this._timeline.stop();
            this._timeline = null;
        }
        this._bubble = null;
        this._dot = null;
        this._glassEffect = null;
    }

    _onFrame() {
        const now = GLib.get_monotonic_time();
        const elapsedSeconds = Math.min((now - this._lastFrame) / 1e6, 0.1);
        this._lastFrame = now;
        this._updateLevel(now);
        const breath = this._breath(now);

        const isRecording = this._state === 'recording';
        const isGlass = this._glassEffect !== null;
        // Recording: a slow breath, plus the voice when the glass does not
        // show it. Transcribing: a quicker pulse
        const voiceSwell = isGlass ? 0 : 0.45 * this._level;
        const scale = isRecording
            ? 1 + 0.12 * breath + voiceSwell
            : 1 + 0.2 * breath;
        this._dot.set_scale(scale, scale);
        this._dot.opacity = isRecording ? 255 : Math.round(150 + 105 * breath);

        if (!isGlass) {
            return;
        }
        // Recording: a faint aurora at rest that flares with the voice.
        // Transcribing: a calm flow while the rim shimmers
        const auroraLevel = isRecording ? 0.1 + 0.9 * this._level : 0.3 + 0.1 * breath;
        // Nearly still in silence, the voice sets the glows in motion
        const auroraSpeed = isRecording ? 0.15 + 3.2 * this._level : 0.6;
        this._auroraTime = (this._auroraTime + elapsedSeconds * auroraSpeed) % 1000;
        const rimBoost = isRecording ? 0.6 * this._level : 0.35 * breath;
        this._glassEffect.setDynamics({
            rimBoost,
            lightAngle: this._followPointer(),
            aurora: {level: auroraLevel, time: this._auroraTime},
        });
    }

    _updateLevel(now) {
        const isListening = this._state === 'recording' && this._wavFile !== null;
        if (!isListening) {
            this._targetLevel = 0;
        } else if (now - this._lastLevelRead >= LEVEL_INTERVAL_US) {
            this._lastLevelRead = now;
            this._targetLevel = this._voiceLevel(readMicDecibels(this._wavFile));
        }
        const smoothing = this._targetLevel > this._level ? LEVEL_ATTACK : LEVEL_RELEASE;
        this._level += (this._targetLevel - this._level) * smoothing;
    }

    /* Voice level between 0 and 1, measured above the room noise floor */
    _voiceLevel(decibels) {
        if (decibels === null) {
            return 0;
        }
        const isQuieter = this._noiseFloor === null || decibels < this._noiseFloor;
        this._noiseFloor = isQuieter ? decibels : this._noiseFloor + FLOOR_RISE_DB;
        const aboveNoise = decibels - this._noiseFloor - VOICE_MARGIN_DB;
        return Math.min(Math.max(aboveNoise / VOICE_RANGE_DB, 0), 1);
    }

    /* 0 to 1 and back, a cosine so it eases at both ends */
    _breath(now) {
        const period = BREATH_PERIOD_US[this._state] ?? BREATH_PERIOD_US.recording;
        const phase = ((now - this._startTime) % period) / period;
        return 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI);
    }

    /* Light angle in degrees toward the pointer, as the glass shader expects it */
    _followPointer() {
        const [pointerX, pointerY] = global.get_pointer();
        const [bubbleX, bubbleY] = this._bubble.get_transformed_position();
        const [width, height] = this._bubble.get_transformed_size();
        const deltaX = pointerX - (bubbleX + width / 2);
        // The shader angle grows counterclockwise, screen y grows downward
        const deltaY = (bubbleY + height / 2) - pointerY;
        const target = Math.atan2(deltaY, deltaX) * 180 / Math.PI;
        // No position before the first layout: keep the current light
        if (!Number.isFinite(target)) {
            return this._lightAngle ?? DEFAULT_LIGHT_ANGLE;
        }
        this._lightAngle = this._lightAngle === null
            ? target
            : approachAngle({current: this._lightAngle, target});
        return this._lightAngle;
    }
}
