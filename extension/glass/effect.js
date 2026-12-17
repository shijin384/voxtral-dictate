// Liquid glass effect for the bubble: captures what is behind the bubble,
// draws a refracted and lit version of it as the bubble background, then
// paints the bubble content on top.
//
// Adapted from Calcite (MIT, see LICENSE in this folder):
// https://github.com/lilyrosary-eng/calcite, calcite@rosary/liquidglass.js
// Changes: debug and metrics probes removed, the corner radius follows the
// bubble height, and any error falls back to the plain bubble for good
// instead of breaking the paint.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {
    currentView, planCapture, damagedRects, coversAll,
    blitRegion, CaptureTarget, addTexturedQuad,
} from './capture.js';

// Backdrop band captured around the bubble, the refraction samples it near
// the edges
const CAPTURE_PADDING = {up: 40, down: 40, l: 40, r: 40};

// Refreshing the band more often makes the refracted image flicker
const BAND_REFRESH_US = 250000;

// Calcite defaults, tuned for a small capsule: softer lensing and dispersion
const GLASS_PARAMS = {
    resolution_x: 1, resolution_y: 1,
    corner_radius: 14,
    max_z: 32,
    displacement_scale: 70,
    edge_smoothing: 1.5,
    profile_shape_n: 3.2,
    ior: 1.15,
    chroma_strength: 0.15,
    tint_strength: 0.10,
    tint_r: 0.95, tint_g: 0.97, tint_b: 1.0,
    specular_intensity: 0.55,
    rim_width: 1.4,
    rim_intensity: 0.85,
    rim_directional_power: 1.6,
    rim_power: 2.6,
    rim_light_color_intensity: 1.0,
    sheen_intensity: 0.35,
    shininess: 28,
    outline_width: 0,
    outline_r: 1, outline_g: 1, outline_b: 1,
    surface_light_enabled: 1,
    highlight_backdrop_color: 1,
    corner_smoothing: 0.6,
    corner_smoothing_enabled: 1,
    ao_intensity: 0.35,
    ao_radius: 7,
    light_angle_deg: -35,
    shadow_radius: 11,
    // The glass is drawn inside the bubble rect only, a drop shadow would
    // fill its corners and show as a dark rectangle
    shadow_intensity: 0,
    shadow_max_radius: 16,
    padding: 0,
    isDock: 0,
    dock_x: 0, dock_y: 0, dock_w: 1, dock_h: 1,
    // Frosted center, so the backdrop reads as behind glass
    blur_radius: 8,
    brightness: 1.0, contrast: 1.02, saturation: 1.06,
    edge_taps_enabled: 1,
    early_exit_enabled: 0,
    debug_view: 0,
    // Dark glass, so the white bubble text stays readable on any backdrop
    scrim_light: 0,
    scrim_strength: 0.35,
    aurora_level: 0,
    aurora_time: 0,
};

/* Split a GLSL source at void main(), Cogl snippets take both parts apart */
function splitShader(source) {
    const match = source.match(/void\s+main\s*\(\s*\)\s*\{/);
    if (match === null) {
        return {decl: source, body: ''};
    }
    const decl = source.substring(0, match.index);
    const rest = source.substring(match.index + match[0].length);
    let depth = 1;
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '{') {
            depth++;
        } else if (rest[i] === '}') {
            depth--;
            if (depth === 0) {
                return {decl, body: rest.substring(0, i)};
            }
        }
    }
    return {decl, body: rest};
}

export const LiquidGlassEffect = GObject.registerClass({
    GTypeName: 'VoxtralDictateGlassEffect',
}, class LiquidGlassEffect extends Clutter.Effect {
    _init(fragSource) {
        super._init();
        this._fragSource = fragSource;
        this._target = new CaptureTarget();
        this._isCaptureDirty = true;
        this._lastBandRefresh = 0;
        this._lastRegion = null;
        this._pipeline = null;
        this._context = null;
        this._locations = new Map();
        // Set after an error: the bubble is then painted without glass
        this._hasFailed = false;
        // Live values from the bubble motion (voice level, pointer light)
        this._rimBoost = 0;
        this._lightAngle = GLASS_PARAMS.light_angle_deg;
        this._aurora = {level: 0, time: 0};
    }

    /* rimBoost from 0 to 1 brightens the rim, lightAngle is in degrees, the
     * aurora level (0 to 1) and time drive the voice glows */
    setDynamics({rimBoost, lightAngle, aurora}) {
        const hasChanged = Math.abs(rimBoost - this._rimBoost) > 0.005
            || Math.abs(lightAngle - this._lightAngle) > 0.2
            || Math.abs(aurora.level - this._aurora.level) > 0.002
            || (aurora.level > 0.001 && aurora.time !== this._aurora.time);
        if (!hasChanged) {
            return;
        }
        this._rimBoost = rimBoost;
        this._lightAngle = lightAngle;
        this._aurora = aurora;
        this.queue_repaint();
    }

    vfunc_paint_node(node, paintContext) {
        const actor = this.get_actor();
        if (actor === null) {
            return;
        }
        if (this._hasFailed) {
            node.add_child(new Clutter.ActorNode(actor, -1));
            return;
        }
        try {
            this._paintGlass({node, paintContext, actor});
        } catch (error) {
            this._hasFailed = true;
            console.warn(`voxtral-dictate: liquid glass disabled after an error: ${error.message}`);
            node.add_child(new Clutter.ActorNode(actor, -1));
        }
    }

    vfunc_set_actor(actor) {
        if (actor === null) {
            this._release();
        }
        super.vfunc_set_actor(actor);
    }

    _release() {
        this._target.dispose();
        this._lastRegion = null;
        this._pipeline = null;
        this._context = null;
        this._locations.clear();
    }

    _buildPipeline(context) {
        const {decl, body} = splitShader(this._fragSource);
        // Cogl declares cogl_sampler0 itself once layer 0 has a texture
        const safeDecl = decl.replace(/uniform\s+sampler2D\s+cogl_sampler\d*\s*;\s*/g, '');
        const pipeline = Cogl.Pipeline.new(context);
        pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        pipeline.add_snippet(Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, safeDecl, body));
        // No set_blend(): the shader outputs premultiplied alpha, which is
        // what the default Cogl blend expects
        this._pipeline = pipeline;
        this._context = context;
        this._locations.clear();
    }

    _setUniform(name, value) {
        if (!this._locations.has(name)) {
            this._locations.set(name, this._pipeline.get_uniform_location(name));
        }
        const location = this._locations.get(name);
        if (location !== null && location !== undefined) {
            // Only scalar uniform setters exist on this Cogl build
            this._pipeline.set_uniform_1f(location, value);
        }
    }

    _paintGlass({node, paintContext, actor}) {
        // Clones (overview thumbnails) would sample our own output
        if (actor.is_in_clone_paint()) {
            node.add_child(new Clutter.ActorNode(actor, -1));
            return;
        }

        const view = currentView();
        // The full view framebuffer: during chrome paint the paint context
        // framebuffer only holds the damaged strip
        const viewFramebuffer = view?.get_framebuffer() ?? null;
        const region = viewFramebuffer === null ? null : planCapture(actor, view, CAPTURE_PADDING);
        if (region === null) {
            // Screenshots paint outside of any view: reuse the last backdrop
            // so they show the glass too
            if (this._lastRegion !== null && this._target.texture !== null) {
                this._drawGlass({node, paintContext, actor, region: this._lastRegion});
            }
            node.add_child(new Clutter.ActorNode(actor, -1));
            return;
        }

        this._target.ensure(viewFramebuffer.get_context(), region.texW, region.texH);
        this._captureBackdrop({paintContext, view, viewFramebuffer, region});
        this._lastRegion = region;
        this._drawGlass({node, paintContext, actor, region});
        // The bubble content (dot, label) on top of the glass
        node.add_child(new Clutter.ActorNode(actor, -1));
    }

    _captureBackdrop({paintContext, view, viewFramebuffer, region}) {
        // The view framebuffer keeps the previous frame outside the damaged
        // area, bubble included. So the bubble own rect is only refreshed by
        // damage, a full capture copies the band around it (Calcite notes)
        const whole = {x: region.srcX, y: region.srcY, width: region.srcW, height: region.srcH};
        const own = {
            x: Math.max(region.srcX, Math.round(region.srcX - region.dstX + region.uv[0] * region.texW)),
            y: Math.max(region.srcY, Math.round(region.srcY - region.dstY + region.uv[1] * region.texH)),
        };
        own.width = Math.max(0, Math.min(Math.round(region.uv[2] * region.texW), region.srcX + region.srcW - own.x));
        own.height = Math.max(0, Math.min(Math.round(region.uv[3] * region.texH), region.srcY + region.srcH - own.y));

        const damaged = this._isCaptureDirty ? null : damagedRects(paintContext, view, region);
        const rects = [];
        if (this._target.justAllocated) {
            this._target.justAllocated = false;
            rects.push(whole);
        } else if (this._isCaptureDirty) {
            rects.push(...bandAround({region, own}));
        }
        this._isCaptureDirty = false;
        rects.push(...(damaged ?? []));

        for (const rect of rects) {
            if (rect.width > 0 && rect.height > 0) {
                blitRegion(viewFramebuffer, this._target.framebuffer, rect, region);
            }
        }

        // A partial damage leaves the band partly stale: refresh it on a later
        // paint, never by forcing a redraw from here (that loops forever)
        const isPartial = damaged !== null && damaged.length > 0 && !coversAll(damaged, region);
        const now = GLib.get_monotonic_time();
        if (isPartial && now - this._lastBandRefresh > BAND_REFRESH_US) {
            this._lastBandRefresh = now;
            this._isCaptureDirty = true;
        }
    }

    _drawGlass({node, paintContext, actor, region}) {
        const context = paintContext.get_framebuffer().get_context();
        if (this._pipeline === null || this._context !== context) {
            this._buildPipeline(context);
        }

        const width = actor.width;
        const height = actor.height;
        this._pipeline.set_layer_texture(0, this._target.texture);
        const params = {
            ...GLASS_PARAMS,
            resolution_x: width,
            resolution_y: height,
            dock_w: width,
            dock_h: height,
            // A capsule: half the height
            corner_radius: Math.floor(Math.min(width, height) / 2),
            rim_intensity: GLASS_PARAMS.rim_intensity * (1 + 1.6 * this._rimBoost),
            specular_intensity: GLASS_PARAMS.specular_intensity * (1 + 0.8 * this._rimBoost),
            sheen_intensity: GLASS_PARAMS.sheen_intensity * (1 + 0.5 * this._rimBoost),
            light_angle_deg: this._lightAngle,
            aurora_level: this._aurora.level,
            aurora_time: this._aurora.time,
            tex_sub_x: region.uv[0],
            tex_sub_y: region.uv[1],
            tex_sub_w: region.uv[2],
            tex_sub_h: region.uv[3],
        };
        for (const [name, value] of Object.entries(params)) {
            this._setUniform(name, value);
        }

        const opacity = actor.get_paint_opacity() / 255;
        const color = new Cogl.Color();
        color.init_from_4f(opacity, opacity, opacity, opacity);
        this._pipeline.set_color(color);

        const glassNode = new Clutter.PipelineNode(this._pipeline);
        glassNode.set_name('VoxtralDictateGlass');
        addTexturedQuad(glassNode, width, height);
        node.add_child(glassNode);
    }
});

/* The capture band minus the bubble own rect: up to four strips */
function bandAround({region, own}) {
    if (own.width <= 0 || own.height <= 0) {
        return [{x: region.srcX, y: region.srcY, width: region.srcW, height: region.srcH}];
    }
    const bandBottom = region.srcY + region.srcH;
    const bandRight = region.srcX + region.srcW;
    const ownBottom = own.y + own.height;
    const ownRight = own.x + own.width;
    return [
        {x: region.srcX, y: region.srcY, width: region.srcW, height: own.y - region.srcY},
        {x: region.srcX, y: ownBottom, width: region.srcW, height: bandBottom - ownBottom},
        {x: region.srcX, y: own.y, width: own.x - region.srcX, height: own.height},
        {x: ownRight, y: own.y, width: bandRight - ownRight, height: own.height},
    ];
}
