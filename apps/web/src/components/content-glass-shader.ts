import { glassOptics } from "./glass-optics.js";

// One continuous landscape. Every panel samples the same viewport coordinates, even
// while its edges move. No DOM content (including text and frames) enters the texture.
export const contentFragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 pixel;
uniform sampler2D photo;
uniform vec2 size;
uniform vec2 photoSize;
uniform bool night;
uniform bool liquid;
uniform bool nativeScene;
uniform vec4 panel;
uniform float radius;
uniform vec2 light;
uniform vec3 wave;

${glassOptics}

vec3 landscape(vec2 p, float blur) {
  vec2 anchor = nativeScene ? vec2(.5) : vec2(.5, .49);
  vec3 c = textureLod(photo, anchor + (p - size * anchor) / photoSize, blur).rgb;
  if (night) return nativeScene ? c : c * vec3(.87, .83, .98) + vec3(.04, .022, .072);
  // Same daylight response as the native landscape texture.
  return 1. - vec3(.66, .55, .45) * pow(1. - c, vec3(1.65));
}

float windowReflection(vec2 st) {
  float beam = st.x + .29 * st.y;
  float key = max(0., 1. - beam / .72);
  float band = (beam - .38) / .12;
  float bounce = clamp((beam - .84) / .45, 0., 1.);
  float strength = .52 * key * key + .32 * exp(-band * band) * (1. - st.y)
                 + .40 * bounce * bounce + .16 * pow(max(0., 1. - st.y), 6.);
  return night ? .06 * strength : strength;
}

void main() {
  vec2 p = uv * size;
  // Cover scales both axes equally. Use mipmaps only when a screen pixel
  // spans multiple source texels, keeping full detail on Retina displays.
  float baseLod = log2(max(1., float(textureSize(photo, 0).x) * fwidth(p.x) / photoSize.x));
  if (radius < 0.) {
    // A little more light behind the unframed page headings.
    vec3 c = landscape(p, baseLod);
    float brightness = dot(c, vec3(.21,.72,.07));
    c = night ? c * (.91 - .36 * smoothstep(.34,.69,brightness))
              : mix(c, vec3(.9,.97,1.), .22 + .35 * exp(-p.y / 124.));
    pixel = vec4(c, 1.);
    return;
  }
  vec2 halfSize = panel.zw * .5;
  vec2 d = p - panel.xy - halfSize;
  GlassEdge edge = glassEdge(d, halfSize, radius);
  float coverage = clamp(.5 + edge.depth / max(.001, fwidth(edge.depth)), 0., 1.);
  if (coverage <= 0.) discard;

  // At rest the flat center samples exactly the same texel as the scene.
  vec2 offset = edge.bend;
  float caustic = 0.;
  if (wave.z < 1.8) {
    vec2 delta = p - wave.xy;
    float dist = length(delta);
    float phase = dist - wave.z * 262.;
    float band = (phase + 13.) / 43.;
    float energy = exp(-band*band - wave.z*1.45) * smoothstep(0.,10.,dist);
    float slope = cos(phase * (.245-.0009*phase)) * energy;
    offset += delta / max(dist,.1) * slope * 21.;
    caustic = .105 * energy * sin(phase*.24) + .17 * slope * slope;
  }
  float sheen = liquid ? windowReflection(clamp((p - panel.xy) / panel.zw, 0., 1.)) : 0.;
  // A clear perimeter retains the scene's fine detail. In the reading area,
  // diffuse the same image and protect contrast under small type.
  if (nativeScene) {
    // The native window supplies the scene through the clear center. Only
    // sample the photograph for light reflected by the curved perimeter.
    float glint = exp(-length(light - p) / 76.);
    float amount = sheen + (night ? .05 : .11) * glint + max(0., caustic);
    vec3 reflection = night ? vec3(.74, .82, .95) : vec3(.95, .99, 1.);
    if (edge.roll > 0.) {
      vec3 sky = landscape(p + offset, baseLod);
      vec3 rim = glassLight(mix(sky, reflection, night ? .14 : .45), edge, p, size, light, sky);
      if (night) rim = mix(sky, rim, .42);
      reflection = mix(reflection, rim, smoothstep(0., .45, edge.roll));
      amount += edge.roll * (night ? (.24 + .14 * glint) : (.63 + .27 * glint));
    }
    pixel = vec4(reflection, clamp(amount, 0., 1.) * coverage);
    return;
  }
  float frost = liquid ? 0. : smoothstep(1.5, 11., edge.depth);
  vec3 c = landscape(p + offset, mix(baseLod, max(baseLod, 2.5), frost));
  c = night ? mix(c, vec3(.06, .08, .15), .23 + .11 * frost)
            : mix(c, vec3(.95, .98, 1.), .21 + .16 * frost);
  c = mix(c, vec3(.95, .99, 1.), sheen);
  float sky = 1. - smoothstep(.0, .96, length((p - size * vec2(.16, -.14)) / size));
  c += .065 * sky + .048 * exp(-length(light - p) / 102.) + caustic;
  if (night) c *= 1. - .29 * (liquid ? .72 : frost) * smoothstep(.26, .52, dot(c, vec3(.21,.72,.07)));
  if (edge.roll > 0.) {
    vec3 reflected = landscape(p + edge.normal * 82., 3.);
    c = glassLight(c, edge, p, size, light, reflected);
  }
  pixel = vec4(c, coverage);
}`;
