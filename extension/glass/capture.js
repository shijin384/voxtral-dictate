// Backdrop capture for the liquid glass bubble.
//
// Vendored from Calcite (MIT, see LICENSE in this folder):
// https://github.com/lilyrosary-eng/calcite, calcite@rosary/capture.js
// Unused helpers were removed, the rest is unchanged.
//
// capture.js — backdrop capture for Calcite.
//
// Written from scratch against the Mutter/Cogl API this extension actually
// needs. It deliberately does NOT share code with blur-my-shell: the earlier
// version borrowed its painted-view/damage plumbing, which is GPL-3.0, and this
// project is MIT.
//
// What we need, in order:
//
//   1. Know which stage view is mid-paint. Shell chrome (panel, dash, popups)
//      paints inside a per-monitor view; the windows and wallpaper behind it
//      are already in that view's framebuffer. `global.stage` emits
//      before-paint(view) / after-paint, so we keep the current one.
//   2. Turn an actor's stage-space rect (+ a padding band) into a rectangle in
//      that framebuffer's device pixels. All surfaces here are axis-aligned, so
//      the actor's transformed extents are enough -- no projection matrix.
//   3. Clip that rectangle to the framebuffer. If the band hangs off an edge the
//      surviving content is shifted inside our texture; that shift must be
//      remembered or the sampled sub-rect drifts (this bit us before).
//   4. Keep one offscreen texture per surface, reused across frames, and copy
//      only what the compositor actually repainted (damage) into it.
//
// The public surface is: watchStage(), currentView(), planCapture(),
// damagedRects(), and the CaptureTarget class.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Mtk from 'gi://Mtk';

/* ---------------------------------------------------------------- *
 * 1. Which view is painting right now                                *
 * ---------------------------------------------------------------- */

let _view = null;

// Must be called once, from Extension.enable(). Returns the signal ids so
// disable() can disconnect them (leaking these across enable/disable cycles is
// how you end up with a stale view pointer and a black bar).
export function watchStage() {
    const before = global.stage.connect('before-paint', (_stage, view) => {
        _view = view;
    });
    const after = global.stage.connect('after-paint', () => {
        _view = null;
    });
    return [before, after];
}

export function currentView() { return _view; }

/* ---------------------------------------------------------------- *
 * 2. Stage rect -> framebuffer pixels -> capture region              *
 * ---------------------------------------------------------------- */

// Device-pixel edge of a logical coordinate inside a view framebuffer.
// `layout` is the view's origin in stage space, `scale` its device scale.
const toDevice = (logical, origin, scale) => (logical - origin) * scale;

/**
 * Work out where to read from, and where the result lives in our texture.
 *
 * @param actor  surface to capture behind (panel, dock pill, popup box)
 * @param view   the view being painted
 * @param pad    {up, down, l, r} logical px of extra backdrop around the actor
 * @returns {null | {
 *   srcX, srcY,          // top-left in framebuffer pixels (clipped, >= 0)
 *   srcW, srcH,          // how many pixels we may read (clipped)
 *   texW, texH,          // offscreen size: the UNclipped band
 *   dstX, dstY,          // where the clipped content sits inside the texture
 *   uv: [u0, v0, u1, v1] // actor rect inside the texture, 0..1
 * }}
 */
export function planCapture(actor, view, pad = { up: 0, down: 0, l: 0, r: 0 }) {
    if (!actor || !view) return null;

    // Actor box in stage logical coords. We take the allocation vertices rather
    // than the transformed extents: extents can grow to include overflowing
    // children, and any mismatch between the box we sample and the quad we draw
    // shows up as a constant offset in the refracted image.
    const verts = actor.get_abs_allocation_vertices();
    if (!verts || verts.length < 4) return null;
    let ax = Infinity, ay = Infinity, ar = -Infinity, ab = -Infinity;
    for (const v of verts) {
        if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
        if (v.x < ax) ax = v.x;
        if (v.y < ay) ay = v.y;
        if (v.x > ar) ar = v.x;
        if (v.y > ab) ab = v.y;
    }
    const aw = ar - ax, ah = ab - ay;
    if (aw <= 0 || ah <= 0) return null;

    const layout = view.layout;
    const scale = view.get_scale();
    const fb = view.get_framebuffer();
    if (!fb) return null;

    // Actor edges in device px.
    const aL = toDevice(ax, layout.x, scale);
    const aT = toDevice(ay, layout.y, scale);
    const aR = toDevice(ax + aw, layout.x, scale);
    const aB = toDevice(ay + ah, layout.y, scale);

    // Band = actor plus padding, snapped OUTWARD to the logical pixel grid.
    //
    // Snapping matters for stability, not just tidiness: a surface whose
    // allocation lands on a fractional pixel (a menu mid-animation, a dock that
    // resizes by fractions of a pixel as icons scale) otherwise yields a
    // capture rect that changes by a pixel or two every frame. That changes the
    // offscreen size, which forces a texture rebuild and shifts the sampled
    // sub-rect -- visible as the whole surface jittering.
    const snap = v => Math.round(v / scale) * scale;
    const bandL = snap(aL - pad.l * scale);
    const bandT = snap(aT - pad.up * scale);
    const bandR = snap(aR + pad.r * scale);
    const bandB = snap(aB + pad.down * scale);

    const texW = bandR - bandL;
    const texH = bandB - bandT;
    if (texW <= 0 || texH <= 0) return null;

    // Clip to what actually exists in the framebuffer. Surface placed flush
    // against a screen edge (a popup near the top, a dock near the bottom) will
    // hang off it, and the surviving pixels land offset inside the texture.
    const srcX = Math.max(0, bandL);
    const srcY = Math.max(0, bandT);
    const srcR = Math.min(fb.get_width(), bandR);
    const srcB = Math.min(fb.get_height(), bandB);
    const srcW = srcR - srcX;
    const srcH = srcB - srcY;
    if (srcW <= 0 || srcH <= 0) return null;

    // Remember the shift: panelUV must include it, or the sampled sub-rect
    // slides by exactly this many pixels (the original popup-sampling bug).
    const dstX = srcX - bandL;
    const dstY = srcY - bandT;

    return {
        srcX, srcY, srcW, srcH,
        texW, texH, dstX, dstY,
        // A framebuffer pixel at x lands in the texture at (x - bandL) whatever
        // got clipped, so the actor's sub-rect is just its offset from bandL.
        uv: [
            (aL - bandL) / texW,
            (aT - bandT) / texH,
            (aR - aL) / texW,
            (aB - aT) / texH,
        ],
    };
}

/* ---------------------------------------------------------------- *
 * 3. Which parts of the region the compositor just repainted         *
 * ---------------------------------------------------------------- */

/**
 * Damage clip -> capture-space rects, intersected with the region.
 * An empty array means "nothing behind us changed"; null means "unknown, copy
 * everything". Both are distinct from "copy nothing", so callers must not
 * collapse them.
 */
export function damagedRects(context, view, region) {
    if (!context || !view || !region) return null;
    const clip = context.get_redraw_clip();
    if (!clip) return null;

    const layout = view.layout;
    const scale = view.get_scale();
    // With a fractional scale a logical pixel spans a non-integer number of
    // device pixels, so round the damage box outward; rounding inward can miss
    // the last texel of a moving edge.
    const slack = Number.isInteger(scale) ? 0 : 1;

    const rects = [];
    const it = new Mtk.RegionIterator();
    for (it.init(clip); !it.at_end(); it.next()) {
        const r = it.rectangle;
        // Damage arrives in stage logical coords; move it into device px.
        let x0 = Math.floor((r.x - layout.x) * scale) - slack;
        let y0 = Math.floor((r.y - layout.y) * scale) - slack;
        let x1 = Math.ceil((r.x + r.width - layout.x) * scale) + slack;
        let y1 = Math.ceil((r.y + r.height - layout.y) * scale) + slack;

        // Intersect with the capture region.
        x0 = Math.max(x0, region.srcX);
        y0 = Math.max(y0, region.srcY);
        x1 = Math.min(x1, region.srcX + region.srcW);
        y1 = Math.min(y1, region.srcY + region.srcH);
        if (x1 > x0 && y1 > y0)
            rects.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    }
    return rects;
}

/** Does `rects` already cover the whole capture region? */
export function coversAll(rects, region) {
    if (!Array.isArray(rects) || rects.length === 0) return false;
    if (rects.length === 1) {
        const r = rects[0];
        return r.x === region.srcX && r.y === region.srcY
            && r.width === region.srcW && r.height === region.srcH;
    }
    const missing = Mtk.Region.create_rectangle(new Mtk.Rectangle({
        x: region.srcX, y: region.srcY, width: region.srcW, height: region.srcH,
    }));
    for (const r of rects)
        missing.subtract_rectangle(new Mtk.Rectangle(r));
    const empty = missing.is_empty();
    return empty;
}

/* ---------------------------------------------------------------- *
 * 4. Copying pixels: one place that knows the Cogl API difference    *
 * ---------------------------------------------------------------- */

// Mutter renamed cogl_blit_framebuffer() to CoglFramebuffer::blit; GJS exposes
// whichever this build has. Signature is (source, target, sx, sy, dx, dy, w, h).
function copyPixels(source, target, sx, sy, dx, dy, w, h) {
    if (typeof source.blit === 'function')
        return source.blit(target, sx, sy, dx, dy, w, h);
    return Cogl.blit_framebuffer(source, target, sx, sy, dx, dy, w, h);
}

export function blitRegion(source, target, rect, region) {
    if (rect.width <= 0 || rect.height <= 0) return;
    copyPixels(
        source, target,
        region.srcX + (rect.x - region.srcX),
        region.srcY + (rect.y - region.srcY),
        region.dstX + (rect.x - region.srcX),
        region.dstY + (rect.y - region.srcY),
        rect.width, rect.height);
}

/* ---------------------------------------------------------------- *
 * 5. Per-surface offscreen                                            *
 * ---------------------------------------------------------------- */

export class CaptureTarget {
    constructor() {
        this.texture = null;
        this.framebuffer = null;
        this.pipeline = null;       // plain textured pipeline for the blit
        this.context = null;
        this.texW = 0;
        this.texH = 0;
        this.region = null;
        // True right after a texture was (re)created: it is transparent, so the
        // first paint afterwards must fill it completely.
        this.justAllocated = true;
    }

    // Rebuild only when the size or the Cogl context changed; otherwise keep
    // the same texture so the GPU doesn't churn a 4K offscreen each frame.
    ensure(context, texW, texH) {
        if (this.texture && this.context === context
            && this.texW === texW && this.texH === texH)
            return true;
        this.dispose();
        this.texture = Cogl.Texture2D.new_with_size(context, texW, texH);
        this.texture.set_components(Cogl.TextureComponents.RGBA);
        this.texture.allocate();
        this.framebuffer = Cogl.Offscreen.new_with_texture(this.texture);
        this.framebuffer.allocate();
        // Clear to transparent so a partially covered texture (band clipped by a
        // screen edge) never samples uninitialised memory.
        this.framebuffer.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);
        this.pipeline = Cogl.Pipeline.new(context);
        this.pipeline.set_layer_texture(0, this.texture);
        this.pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        this.pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        this.context = context;
        this.texW = texW;
        this.texH = texH;
        this.justAllocated = true;
        return true;
    }

    dispose() {
        this.pipeline = null;
        this.framebuffer = null;
        this.texture = null;
        this.context = null;
        this.texW = this.texH = 0;
        this.region = null;
    }
}

/* ---------------------------------------------------------------- *
 * 6. Drawing the actor's own texture as a quad                       *
 * ---------------------------------------------------------------- */

const _quad = new Clutter.ActorBox();

/** Attach a textured quad (actor rect -> 0..1 UV) to a paint node. */
export function addTexturedQuad(node, w, h, uv = [0, 0, 1, 1]) {
    _quad.init(0, 0, w, h);
    node.add_texture_rectangle(_quad, uv[0], uv[1], uv[0] + uv[2], uv[1] + uv[3]);
}
