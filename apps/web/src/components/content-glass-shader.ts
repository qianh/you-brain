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
uniform vec4 panel;
uniform float radius;
uniform vec2 light;
uniform vec3 wave;

${glassOptics}

vec3 landscape(vec2 p, float blur) {
  vec2 anchor = vec2(.5, .49);
  vec3 c = textureLod(photo, anchor + (p - size * anchor) / photoSize, blur).rgb;
  if (night) return c * vec3(.87, .83, .98) + vec3(.04, .022, .072);
  float y = clamp(p.y / size.y, 0., 1.);
  vec3 dawn = mix(vec3(.45,.69,.90), vec3(.74,.92,.92), smoothstep(0.,.54,y));
  dawn = mix(dawn, vec3(.24,.58,.66), smoothstep(.55,1.45,y));
  return mix(c, dawn, .52) + vec3(.095,.125,.09);
}

void main() {
  vec2 p = uv * size;
  if (radius < 0.) {
    // A little more light behind the unframed page headings.
    vec3 c = landscape(p, .2);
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

  // Bound the magnification even when the document spans many screens.
  vec2 offset = edge.bend - d * (.025 / (1. + abs(d) / 350.));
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
  // A clear perimeter retains the scene's fine detail. In the reading area,
  // diffuse the same image and protect contrast under small type.
  float frost = smoothstep(1.5, 11., edge.depth);
  vec3 c = landscape(p + offset, mix(.35, 3.55, frost));
  c = night ? mix(c, vec3(.06, .08, .15), .23 + .11 * frost)
            : mix(c, vec3(.95, .98, 1.), .37 + .12 * frost);
  float sky = 1. - smoothstep(.0, .96, length((p - size * vec2(.16, -.14)) / size));
  c += .065 * sky + .048 * exp(-length(light - p) / 102.) + caustic;
  if (night) c *= 1. - .29 * frost * smoothstep(.26, .52, dot(c, vec3(.21,.72,.07)));
  if (edge.roll > 0.) {
    vec3 reflected = landscape(p + edge.normal * 82., 3.);
    c = glassLight(c, edge, p, size, light, reflected);
  }
  pixel = vec4(c, coverage);
}`;
