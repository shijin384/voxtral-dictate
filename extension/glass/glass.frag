// Vendored from Calcite, changes for a small bubble: EDGE_LENS_BAND 22 to 15
// (flat center, lensing on a thin edge), a frost blur in sampleBackdrop and
// a voice aurora, colored glows reacting to the voice (MIT, see LICENSE in this folder):
// https://github.com/lilyrosary-eng/calcite, calcite@rosary/shaders/glass.frag
//
// Calcite — Cogl fragment snippet (void main() form, split by liquidglass.js).
//
// Shader math derives from ryohsuke1231/liquid-glass (MIT):
//   Copyright (c) 2026 Ryosuke Watanabe — https://github.com/ryohsuke1231/liquid-glass
// Ported to a single-layer Cogl snippet: SDF rounded-rect, Snell refraction,
// Fresnel rim, specular, chromatic dispersion, in-shader soft blur, drop shadow.
// The captured backdrop is cogl_sampler0 (Cogl declares it), so the second
// "blurred layer" of the original is produced by in-shader taps instead.
//
// Cogl auto-declares: cogl_sampler0, cogl_tex_coord_in[0], cogl_color_out.

uniform float resolution_x;
uniform float resolution_y;
uniform float corner_radius;
uniform float max_z;
uniform float displacement_scale;
uniform float edge_smoothing;
uniform float profile_shape_n;
uniform float ior;
uniform float chroma_strength;
uniform float tint_strength;
uniform float tint_r;
uniform float tint_g;
uniform float tint_b;
uniform float specular_intensity;
uniform float rim_width;
uniform float rim_intensity;
uniform float rim_directional_power;
uniform float rim_power;
uniform float rim_light_color_intensity;
uniform float sheen_intensity;
uniform float shininess;
uniform float outline_width;
uniform float outline_r;
uniform float outline_g;
uniform float outline_b;
uniform float surface_light_enabled;
uniform float highlight_backdrop_color;
uniform float corner_smoothing;
uniform float corner_smoothing_enabled;
uniform float ao_intensity;
uniform float ao_radius;
uniform float light_angle_deg;
uniform float shadow_radius;
uniform float shadow_intensity;
uniform float shadow_max_radius;
uniform float padding;
uniform float isDock;
uniform float dock_x;
uniform float dock_y;
uniform float dock_w;
uniform float dock_h;
uniform float blur_radius;       // px of in-shader soft-blur footprint
uniform float brightness;
uniform float contrast;
uniform float saturation;
uniform float edge_taps_enabled;
uniform float early_exit_enabled;
uniform float debug_view;
uniform float scrim_light;   // 0 = dark glass (light text), 1 = light glass (dark text)
uniform float scrim_strength; // multiplier for the legibility scrim (0 = clearest)
uniform float aurora_level;   // 0 = no aurora, 1 = loud voice
uniform float aurora_time;    // drift phase, advances faster with the voice

// Voice aurora (voxtral-dictate): colored glows drifting inside the glass.
// The voice makes them stronger and wider. They are mixed in as saturated
// colors rather than added light, so they never wash out to white.
vec3 auroraGlow(vec2 pixel, vec2 resolution) {
    float spread = resolution.y * (0.45 + 0.5 * aurora_level);
    vec3 glow = vec3(0.0);
    for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float speed = 0.55 + 0.23 * fi;
        vec2 center = resolution * vec2(
            0.5 + 0.42 * sin(aurora_time * speed + fi * 1.7),
            0.5 + 0.30 * sin(aurora_time * (speed * 1.3) + fi * 2.9));
        vec3 color = i == 0 ? vec3(0.20, 0.45, 1.00)   // blue
                   : i == 1 ? vec3(0.68, 0.30, 1.00)   // violet
                   : i == 2 ? vec3(1.00, 0.32, 0.62)   // pink
                   :          vec3(0.15, 0.85, 1.00);  // cyan
        vec2 delta = (pixel - center) / vec2(spread * 1.6, spread);
        glow += color * exp(-dot(delta, delta) * 1.8);
    }
    return glow;
}

// Panel sub-rect inside the captured band: [x, y, w, h] as fractions. Set per
// paint by the JS as SCALAR uniforms (set_uniform_1f works; this Cogl has no
// set_uniform_4f, which is why the old vec4 u_texSub never arrived). If unset
// (older JS), fall back to the top-bar band: panel + PAD.down=220, full width.
uniform float tex_sub_x;
uniform float tex_sub_y;
uniform float tex_sub_w;
uniform float tex_sub_h;
vec4 texSubRect() {
    if (tex_sub_w > 0.001)
        return vec4(tex_sub_x, tex_sub_y, tex_sub_w, tex_sub_h);
    float h = resolution_y / (resolution_y + 220.0);
    return vec4(0.0, 0.0, 1.0, h);
}
vec2 toBackdrop(vec2 p) {
    vec4 t = texSubRect();
    // Texture is top-down (v=0 = screen top): the actor's local top maps to the
    // sub-rect's top (t.y), its bottom to t.y + t.w. Works for any actor
    // position (top bar, bottom/left/right dock).
    return vec2(t.x + p.x * t.z, t.y + p.y * t.w);
}

#define EDGE_LENS_FALLOFF 2.4
#define EDGE_LENS_REACH 96.0
#define EDGE_LENS_BAND 15.0
#define HIGHLIGHT_CHROMA_GAIN 1.25

// Signed distance to a circular-cornered rounded rectangle.
float sdCircleRoundRect(vec2 p, vec2 b, float r) {
    vec2 d = abs(p) - b + vec2(r);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0)) - r;
}

// Superellipse corner (radius, exponent).
vec2 cornerShape(vec2 b, float r) {
    r = min(r, min(b.x, b.y));
    float s = clamp(corner_smoothing, 0.0, 1.0) * corner_smoothing_enabled;
    float k = min(1.0 + s, max(min(b.x, b.y) / max(r, 1.0e-3), 1.0));
    float n = -1.0 / log2(1.0 - 0.29289322 / k);
    return vec2(r * k, n);
}

// Superellipse norm (|x|^n + |y|^n)^(1/n), scaled to stay in range.
float superLength(vec2 q, float n) {
    float m = max(q.x, q.y);
    if (m <= 0.0)
        return 0.0;
    vec2 u = q / m;
    return m * pow(pow(u.x, n) + pow(u.y, n), 1.0 / n);
}

// Signed distance to a superellipse-cornered rounded rectangle.
float sdRoundRect(vec2 p, vec2 b, vec2 corner) {
    float r = corner.x;
    float n = corner.y;
    vec2 d = abs(p) - b + vec2(r);
    vec2 q = max(d, 0.0);
    float len = superLength(q, n);
    if (len <= 0.0)
        return max(d.x, d.y) - r;
    vec2 g = pow(q / len, vec2(n - 1.0));
    float gradLen = mix(1.0, length(g), clamp(len / max(r, 1.0e-3), 0.0, 1.0));
    return (len - r) / max(gradLen, 0.5);
}

// Depth into the bevel, 0 at the edge to 1 at its inner end.
float normalizedDepth(float d, vec2 b, float r) {
    float maxDepth = max(r, 1.0);
    float interiorDepth = max(-d, 0.0);
    return clamp(interiorDepth / maxDepth, 0.0, 1.0);
}

// Superellipse profile: h = H * (1 - (1 - t)^n)^(1/n), t: edge=0 -> center=1.
float profileHeight(float t, float zScale) {
    float n = max(profile_shape_n, 1.01);
    float invT = clamp(1.0 - t, 0.0, 1.0);
    float inner = max(1.0 - pow(invT, n), 0.0);
    float h = pow(inner, 1.0 / n);
    return h * zScale;
}

float getHeight(vec2 p, vec2 b, vec2 corner, float band, float zScale) {
    float d = sdRoundRect(p, b, corner);
    float smoothZone = max(edge_smoothing, 1.0);
    if (d > smoothZone)
        return 0.0;
    float t = normalizedDepth(d, b, band);
    float h = profileHeight(t, zScale);
    float fade = 1.0 - smoothstep(-smoothZone, smoothZone, d);
    return h * fade;
}

float lensBandFor(float halfMin) {
    return max(min(EDGE_LENS_BAND, halfMin), 1.0);
}

float lensScaleFor(float band) {
    return band / max(EDGE_LENS_BAND, 1.0);
}

float gradientStep(vec2 resolution) {
    float minRes = max(min(resolution.x, resolution.y), 1.0);
    return clamp(minRes / 560.0, 0.45, 1.20);
}

vec2 sdRoundRectDir(vec2 p, vec2 b, vec2 corner) {
    vec2 q = abs(p) - b + vec2(corner.x);
    if (max(q.x, q.y) < 0.0) {
        return (q.x > q.y) ? vec2(sign(p.x), 0.0) : vec2(0.0, sign(p.y));
    }
    vec2 u = max(q, 0.0) / max(max(q.x, q.y), 1.0e-6);
    return sign(p) * normalize(pow(u, vec2(corner.y - 1.0)) + vec2(1e-6));
}

vec2 heightGradient(vec2 p, vec2 b, vec2 corner, float band, float zScale, vec2 resolution) {
    vec2 dir = sdRoundRectDir(p, b, corner);
    float e = gradientStep(resolution);
    float hOut = getHeight(p + dir * e, b, corner, band, zScale);
    float hIn  = getHeight(p - dir * e, b, corner, band, zScale);
    return dir * ((hOut - hIn) / (2.0 * e));
}

vec3 getNormal(vec2 gradH) {
    return normalize(vec3(-gradH.x, -gradH.y, 1.0));
}

// UV displacement from refraction through the surface (Snell's law).
vec2 getDisplacement(float d, vec3 normal, vec2 resolution) {
    if (d > 0.0)
        return vec2(0.0);
    vec3 viewDir = vec3(0.0, 0.0, -1.0);
    float eta = 1.0 / max(ior, 1.001);
    vec3 refractedRay = refract(viewDir, normal, eta);
    if (length(refractedRay) < 0.0001)
        return vec2(0.0);
    float minRes = max(min(resolution.x, resolution.y), 1.0);
    float safe_z = max(-refractedRay.z, 0.15);
    vec2 displacement = (refractedRay.xy / safe_z) *
                        (displacement_scale / max(resolution, vec2(1.0)));
    // Floor the displacement so a thin top bar (small minRes) still refracts
    // visibly — the 0.30*minRes cap alone yields only ~9px on a 30px panel.
    float max_disp_px = max(0.30 * minRes, 26.0);
    vec2 dispPx = displacement * resolution;
    float dispLenPx = length(dispPx);
    if (dispLenPx > max_disp_px) {
        displacement *= max_disp_px / dispLenPx;
    }
    return displacement;
}

// Pulls UVs near the texture edge back inside, so bilinear filtering never
// reads the black outside it.
vec2 stabilizedUV(vec2 candidate, vec2 fallback) {
    vec2 clamped = clamp(candidate, vec2(0.001), vec2(0.999));
    float edgeDist = min(min(candidate.x, candidate.y), min(1.0 - candidate.x, 1.0 - candidate.y));
    float keep = smoothstep(-0.04, 0.03, edgeDist);
    return mix(fallback, clamped, keep);
}

// Averages the captured backdrop over the part of the source this pixel covers.
// `ext` is half that footprint as a UV vector along the compression; vec2(0)
// keeps the plain four RGSS taps. `blur_radius` widens the spread for frosting.
vec3 sampleBackdrop(vec2 uvc, vec2 ext, vec2 texel, vec2 resolution) {
    // Per-axis scale from panel-normalized space to the (possibly padded)
    // backdrop texture: the panel sub-rect's width/height (see texSubRect).
    vec4 _t = texSubRect();
    vec2 ss = vec2(_t.z - _t.x, _t.w - _t.y);
    vec2 o1 = vec2( 0.375, -0.125) * texel * ss;
    vec2 o2 = vec2( 0.125,  0.375) * texel * ss;
    vec2 o3 = vec2(-0.375,  0.125) * texel * ss;
    vec2 o4 = vec2(-0.125, -0.375) * texel * ss;

    vec3 sum =
        texture2D(cogl_sampler0, uvc + o1).rgb +
        texture2D(cogl_sampler0, uvc + o2).rgb +
        texture2D(cogl_sampler0, uvc + o3).rgb +
        texture2D(cogl_sampler0, uvc + o4).rgb;

    // Frost (voxtral-dictate addition): a Gaussian blur in every direction,
    // the lens only blurs along its displacement so the flat center stays
    // sharp. The taps follow a golden angle spiral: an even ring of taps
    // would show as ghost copies of text behind the bubble
    if (blur_radius > 0.5) {
        vec2 r = vec2(blur_radius) / resolution * ss;
        vec3 frost = vec3(0.0);
        float frostWeight = 0.0;
        for (int i = 0; i < 32; i++) {
            float fi = float(i) + 0.5;
            float rho = sqrt(fi / 32.0);
            float a = fi * 2.3999632;
            float w = exp(-2.0 * rho * rho);
            frost += texture2D(cogl_sampler0, uvc + vec2(cos(a), sin(a)) * r * rho).rgb * w;
            frostWeight += w;
        }
        sum = sum * 0.25 * 0.1 + frost / frostWeight * 0.9;
        if (dot(ext, ext) <= 0.0)
            return sum;
        return mix(sum, (sum + texture2D(cogl_sampler0, uvc + ext * ss * 0.5).rgb
            + texture2D(cogl_sampler0, uvc - ext * ss * 0.5).rgb) / 3.0, 0.5);
    }

    if (dot(ext, ext) <= 0.0)
        return sum * 0.25;

    sum +=
        texture2D(cogl_sampler0, uvc + ext * ss * 0.90 + o1).rgb +
        texture2D(cogl_sampler0, uvc + ext * ss * 0.55 + o2).rgb +
        texture2D(cogl_sampler0, uvc + ext * ss * 0.22 + o3).rgb +
        texture2D(cogl_sampler0, uvc - ext * ss * 0.22 + o4).rgb +
        texture2D(cogl_sampler0, uvc - ext * ss * 0.55 + o1).rgb +
        texture2D(cogl_sampler0, uvc - ext * ss * 0.90 + o2).rgb;

    return sum * 0.1;
}

float ditherLSB(vec2 p) {
    return (fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
}

float erfcPositive(float x) {
    float p = 1.0 + x * (0.278393 + x * (0.230389 + x * (0.000972 + x * 0.078108)));
    float p2 = p * p;
    return 1.0 / (p2 * p2);
}

vec3 toOklab(vec3 c) {
    vec3 lin = pow(max(c, 0.0), vec3(2.2));
    vec3 lms = vec3(
        dot(lin, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
        dot(lin, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
        dot(lin, vec3(0.0883024619, 0.2817188376, 0.6299787005)));
    lms = pow(max(lms, 0.0), vec3(1.0 / 3.0));
    return vec3(
        dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
        dot(lms, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
        dot(lms, vec3(0.0259040371, 0.7827717662, -0.8086757660)));
}

vec3 oklabToLinear(vec3 lab) {
    vec3 lms = vec3(
        dot(lab, vec3(1.0, 0.3963377774, 0.2158037573)),
        dot(lab, vec3(1.0, -0.1055613458, -0.0638541728)),
        dot(lab, vec3(1.0, -0.0894841775, -1.2914855480)));
    lms = lms * lms * lms;
    return vec3(
        dot(lms, vec3(4.0767416621, -3.3077115913, 0.2309699292)),
        dot(lms, vec3(-1.2684380046, 2.6097574011, -0.3413193965)),
        dot(lms, vec3(-0.0041960863, -0.7034186147, 1.7076147010)));
}

float gamutRoom(float from, float delta) {
    if (delta > 1.0e-6)
        return (1.0 - from) / delta;
    if (delta < -1.0e-6)
        return -from / delta;
    return 1.0;
}

// Highlights keep the backdrop's hue instead of washing out to white.
vec3 backdropHighlight(vec3 base, vec3 lit, float light) {
    vec3 litLab = toOklab(lit);
    vec2 baseChroma = toOklab(base).yz * HIGHLIGHT_CHROMA_GAIN;
    litLab.yz = mix(litLab.yz, baseChroma, clamp(light * 4.0, 0.0, 1.0));

    vec3 from = pow(max(lit, 0.0), vec3(2.2));
    vec3 delta = oklabToLinear(litLab) - from;
    float t = min(min(gamutRoom(from.r, delta.r), gamutRoom(from.g, delta.g)),
                  min(gamutRoom(from.b, delta.b), 1.0));
    return pow(clamp(from + delta * max(t, 0.0), 0.0, 1.0), vec3(1.0 / 2.2));
}

vec3 applySCB(vec3 color, float b, float c, float s) {
    color *= b;
    color = mix(vec3(0.5), color, c);
    float luma = dot(color, vec3(0.299, 0.587, 0.114));
    color = mix(vec3(luma), color, s);
    return max(color, 0.0);
}

void main() {
    vec2 resolution = vec2(resolution_x, resolution_y);
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 uvBk = toBackdrop(uv);
    vec2 pixel_coord = uv * resolution;

    // Debug: show the captured backdrop directly so we can verify what the glass
    // samples (and that capture works). raw=2, sdf=1, off=0.
    if (debug_view > 1.5) {
        vec3 raw = texture2D(cogl_sampler0, uvBk).rgb;
        cogl_color_out = vec4(max(raw, 0.0), 1.0);
        return;
    }

    float edgeFeather = max(edge_smoothing, 0.75);

    vec2 dock_center = vec2(dock_x + dock_w * 0.5, dock_y + dock_h * 0.5);
    vec2 local_pos = pixel_coord - dock_center;

    vec2 actual_size = vec2(dock_w, dock_h) - vec2(padding * 2.0);
    vec2 box_size = max(actual_size * 0.5, vec2(1.0));

    vec3 activeTint = vec3(tint_r, tint_g, tint_b);

    vec2 corner = cornerShape(box_size, corner_radius);
    float d = sdRoundRect(local_pos, box_size, corner);

    float lensBand = lensBandFor(min(box_size.x, box_size.y));
    float lensScale = lensScaleFor(lensBand);

    float outsideTransition = smoothstep(-edgeFeather, edgeFeather, d);
    float insideMask = 1.0 - outsideTransition;
    float outsideMask = outsideTransition;

    float shadowReach = max(shadow_max_radius, 5.0);
    if (early_exit_enabled > 0.5 && debug_view < 0.5 && d >= max(shadowReach, edgeFeather)) {
        cogl_color_out = vec4(0.0);
        return;
    }

    float smoothZoneEarly = max(edge_smoothing, 1.0);
    float interiorThreshold = max(
        max(lensBand + gradientStep(resolution) + smoothZoneEarly, edgeFeather * 4.0),
        max(max(ao_radius, rim_width), outline_width + 1.0));
    if (early_exit_enabled > 0.5 && debug_view < 0.5 && -d >= interiorThreshold) {
        vec2 uvFlat = stabilizedUV(uvBk, uvBk);
        vec2 texelFlat = vec2(0.75) / resolution;
        vec3 flatRgb = (
            texture2D(cogl_sampler0, uvFlat + vec2( 0.375, -0.125) * texelFlat).rgb +
            texture2D(cogl_sampler0, uvFlat + vec2( 0.125,  0.375) * texelFlat).rgb +
            texture2D(cogl_sampler0, uvFlat + vec2(-0.375,  0.125) * texelFlat).rgb +
            texture2D(cogl_sampler0, uvFlat + vec2(-0.125, -0.375) * texelFlat).rgb
        ) * 0.25;
        flatRgb = applySCB(flatRgb, brightness, contrast, saturation);
        flatRgb = mix(flatRgb, vec3(tint_r, tint_g, tint_b), tint_strength);

        vec3 lightDirFlat = normalize(vec3(cos(radians(light_angle_deg)),
                                           sin(radians(light_angle_deg)), 0.38));
        float facing = max(lightDirFlat.z, 0.0);
        float specFlat = pow(facing, max(shininess, 1.0)) * specular_intensity * 0.65;
        float sheenFlat = pow(facing, 1.65) * sheen_intensity;
        float lightFlat = (specFlat + sheenFlat) * surface_light_enabled;
        vec3 litFlat = flatRgb + lightFlat - (flatRgb * lightFlat);
        float maxChannelFlat = max(litFlat.r, max(litFlat.g, litFlat.b));
        if (maxChannelFlat > 1.0) litFlat /= maxChannelFlat;
        litFlat = max(litFlat, 0.0);
        if (highlight_backdrop_color > 0.5 && lightFlat > 0.0)
            litFlat = backdropHighlight(flatRgb, litFlat, lightFlat);
        litFlat = max(litFlat + ditherLSB(pixel_coord), 0.0);
        cogl_color_out = vec4(litFlat, 1.0);
        return;
    }

    float lightAngleRad = radians(light_angle_deg);
    vec2 lightDir2D = vec2(cos(lightAngleRad), -sin(lightAngleRad));
    vec2 shadowDir   = -lightDir2D;
    vec2 outwardDir = normalize(local_pos + vec2(1e-4));
    float lightAlignment = max(dot(outwardDir, shadowDir), 0.0);
    float dirRadius    = 0.85 + lightAlignment * 0.15;
    float dirIntensity = 0.85 + lightAlignment * 0.15;

    float maxRadius = max(shadow_max_radius, 5.0);
    float effectiveRadius    = min(shadow_radius * dirRadius, maxRadius);
    float radiusEnable = smoothstep(0.0, 0.75, shadow_radius);
    float effectiveIntensity = shadow_intensity * dirIntensity * radiusEnable;
    float safeRadius = max(effectiveRadius, 0.001);

    float shadow_t = clamp(d / safeRadius, 0.0, 1.0);
    float edgeShadow = 0.18 * erfcPositive(shadow_t * 2.619) +
        1.17 * erfcPositive(shadow_t * 0.895);
    float shadowWindow = 1.0 - shadow_t * shadow_t;
    shadowWindow = shadowWindow * shadowWindow * shadowWindow;

    float shadowAlpha = clamp(
        edgeShadow * shadowWindow * outsideMask * effectiveIntensity, 0.0, 1.0);
    if (shadowAlpha > 0.0)
        shadowAlpha = max(shadowAlpha + ditherLSB(pixel_coord + vec2(37.0, 17.0)), 0.0);

    if (debug_view > 0.5) {
        float dbgShadow = (debug_view < 1.5) ? pow(shadowAlpha, 0.35) : shadowAlpha;
        float dbgInside = (debug_view < 1.5) ? pow(insideMask, 0.35) : insideMask;
        cogl_color_out = vec4(dbgShadow, dbgInside, 0.0, 1.0);
        return;
    }

    vec3 shadowColor = vec3(0.03, 0.04, 0.08);

    vec2 gradH = heightGradient(local_pos, box_size, corner, lensBand, max_z * lensScale, resolution);
    vec3 normal = getNormal(gradH);

    vec2 disp = getDisplacement(d, normal, resolution);

    float bevelPx = lensBand;
    float depthPx = max(-d, 0.0);
    float edgeT = clamp(1.0 - depthPx / bevelPx, 0.0, 1.0);
    float lensShape = pow(edgeT, EDGE_LENS_FALLOFF);

    vec2 dispPx = disp * resolution * lensShape * lensScale;
    float dispLenPx = length(dispPx);
    vec2 dispDirPx = dispPx / max(dispLenPx, 1.0e-4);
    if (dispLenPx > EDGE_LENS_REACH) {
        dispLenPx = EDGE_LENS_REACH;
        dispPx = dispDirPx * EDGE_LENS_REACH;
    }
    disp = dispPx / max(resolution, vec2(1.0));

    float shapeRate = EDGE_LENS_FALLOFF * pow(edgeT, EDGE_LENS_FALLOFF - 1.0) / bevelPx;
    float footprintPx = 2.0 * dispLenPx * (shapeRate + 1.0 / bevelPx);
    vec2 footprintExt = (footprintPx > 2.0 && edge_taps_enabled > 0.5)
        ? dispDirPx * (min(footprintPx, 64.0) * 0.5) / resolution
        : vec2(0.0);

    // In-shader soft blur: widen the tap footprint by blur_radius (px).
    vec2 blurExt = (blur_radius > 0.5 && edge_taps_enabled > 0.5)
        ? dispDirPx * (blur_radius * 0.5) / resolution
        : vec2(0.0);
    footprintExt = (length(footprintExt) > length(blurExt)) ? footprintExt : blurExt;

    vec2 refractedUv = stabilizedUV(toBackdrop(uv + disp), uvBk);

    vec2 chromaVec = disp * clamp(chroma_strength, 0.0, 1.0);
    vec2 uvG = refractedUv;
    vec2 chromaPx = chromaVec * resolution;
    bool chromaActive = dot(chromaPx, chromaPx) > 1.0e-4;

    float edgeProximity = 1.0 - smoothstep(0.0, edgeFeather * 4.0, -d);
    float aa_spread = mix(0.75, 2.5, edgeProximity);
    vec2 texel = vec2(aa_spread) / resolution;

    vec3 refractedRgb;
    if (chromaActive) {
        vec2 uvR = stabilizedUV(toBackdrop(uv + disp - chromaVec), uvBk);
        vec2 uvB = stabilizedUV(toBackdrop(uv + disp + chromaVec), uvBk);
        refractedRgb = vec3(
            sampleBackdrop(uvR, footprintExt, texel, resolution).r,
            sampleBackdrop(uvG, footprintExt, texel, resolution).g,
            sampleBackdrop(uvB, footprintExt, texel, resolution).b);
    } else {
        refractedRgb = sampleBackdrop(uvG, footprintExt, texel, resolution);
    }

    vec3 adjustedRefracted = applySCB(refractedRgb, brightness, contrast, saturation);
    vec3 refracted = adjustedRefracted;

    vec3 insideBaseColor = mix(refracted, vec3(tint_r, tint_g, tint_b), tint_strength);

    // Legibility scrim. Blur alone cannot guarantee contrast. scrim_light picks
    // the polarity: 0 darkens bright backdrops (light text, e.g. the panel);
    // 1 lightens dark backdrops (dark text, e.g. popups in a light theme).
    float bdLum = dot(insideBaseColor, vec3(0.2126, 0.7152, 0.0722));
    float adaptDark  = smoothstep(0.30, 0.85, bdLum);        // darken on bright
    float adaptLight = 1.0 - smoothstep(0.15, 0.70, bdLum);  // lighten on dark
    float scrimAmt = mix(0.10 + 0.45 * adaptDark,
                         0.10 + 0.30 * adaptLight,
                         scrim_light);
    vec3 scrimColor = mix(vec3(0.055, 0.065, 0.085), vec3(0.90, 0.92, 0.95), scrim_light);
    scrimAmt = clamp(scrimAmt * scrim_strength, 0.0, 0.95);
    insideBaseColor = mix(insideBaseColor, scrimColor, scrimAmt);

    if (aurora_level > 0.001) {
        vec3 glow = auroraGlow(pixel_coord, resolution);
        float coverage = max(glow.r, max(glow.g, glow.b));
        // The hue of the overlapping glows, kept mid bright for the white text
        vec3 hue = glow / max(coverage, 0.001) * 0.72;
        float amount = min(coverage, 1.0) * (0.22 + 0.5 * aurora_level);
        insideBaseColor = mix(insideBaseColor, hue, amount);
    }

    float aoMask = 1.0 - smoothstep(0.0, max(ao_radius, 0.001), -d);

    vec3 lightDir = normalize(vec3(cos(lightAngleRad), sin(lightAngleRad), 0.38));
    vec3 viewDir = vec3(0.0, 0.0, 1.0);
    vec3 reflectDir = reflect(-lightDir, normal);
    float response = 1.0;

    float safeRimWidth = max(rim_width, 0.001);
    float edgeBand = (1.0 - smoothstep(0.0, safeRimWidth, abs(d))) * step(0.0005, rim_width);

    float rimDot = 1.0 - max(dot(normal, viewDir), 0.0);
    float rimFresnel = pow(max(rimDot, 0.0), max(rim_power, 0.001));
    float lightMask = pow(abs(dot(normal, lightDir)), max(rim_directional_power, 1.0));

    float aoLight = mix(1.0, 1.0 - lightMask, surface_light_enabled);
    insideBaseColor *= (1.0 - aoMask * ao_intensity * aoLight);

    float rimShape = mix(pow(edgeBand, 0.85), rimFresnel, 0.55) * edgeBand;
    float finalRimLight = rimShape * lightMask * rim_intensity * rim_light_color_intensity;
    finalRimLight *= response;

    float specularDot = max(dot(reflectDir, viewDir), 0.0);
    float specularLight = pow(specularDot, max(shininess, 1.0));
    specularLight *= specular_intensity * response;
    float specMask = mix(0.25, 1.0, insideMask) * clamp(edgeBand + insideMask * 0.65, 0.0, 1.0);
    specularLight *= specMask;

    float idleRim = edgeBand * 0.008;

    float sheenFacing = max(dot(normal, lightDir), 0.0);
    float surfaceSheen = pow(sheenFacing, 1.65);
    surfaceSheen *= mix(1.0, 0.55, edgeBand);
    float sheenLight = surfaceSheen * sheen_intensity;

    float alpha = insideMask;
    float addedLight = (specularLight + finalRimLight + idleRim + sheenLight) * surface_light_enabled;

    vec3 litColor = insideBaseColor + addedLight - (insideBaseColor * addedLight);
    float maxChannel = max(litColor.r, max(litColor.g, litColor.b));
    if (maxChannel > 1.0) litColor /= maxChannel;
    litColor = max(litColor, 0.0);

    if (highlight_backdrop_color > 0.5 && addedLight > 0.0 && alpha > 0.0)
        litColor = backdropHighlight(insideBaseColor, litColor, addedLight);

    if (outline_width > 0.0) {
        float outlineMask = smoothstep(-outline_width - 0.5, -outline_width + 0.5, d);
        litColor = mix(litColor, vec3(outline_r, outline_g, outline_b), outlineMask);
    }

    float shadowContribution = shadowAlpha * (1.0 - alpha);
    // Premultiplied output to match Cogl's default premultiplied "over" blend
    // (we deliberately avoid set_blend — this host's Cogl blend-string parser
    // can't express "over"). outRgb is already multiplied by its coverage so the
    // default blend composites glass/shadow correctly over the real backdrop.
    vec3 glassPremult  = litColor * alpha;
    vec3 shadowPremult = shadowColor * shadowContribution;
    vec3 outRgb = glassPremult + shadowPremult * (1.0 - alpha);
    float outAlpha = alpha + shadowContribution;

    outRgb = max(outRgb + ditherLSB(pixel_coord) * outAlpha, 0.0);
    cogl_color_out = vec4(outRgb, outAlpha);
}
