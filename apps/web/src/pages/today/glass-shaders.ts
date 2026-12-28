import { glassOptics } from "../../components/glass-optics.js";

const surface = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 pixel;
uniform sampler2D photo;
uniform vec2 size;
uniform vec2 texel;
uniform vec2 offsetPx;
uniform float radius;
uniform float clock;
uniform vec2 light;
uniform vec4 marks[12]; // centre, age in seconds, impulse

${glassOptics}

vec2 p;
vec2 lens;
GlassEdge edge;
vec2 at(vec2 offset) { return 0.5 + (p - 0.5 * size - offsetPx + offset) * texel; }
vec3 scene(vec2 offset, float blur) { return textureLod(photo, at(lens + offset), blur).rgb; }

void bevel() {
  p = uv * size;
  edge = glassEdge(p - .5 * size, .5 * size, radius);
  lens = (.5 * size - p) * .048 + edge.bend;
}

vec3 finish(vec3 c) {
  c += .05 * exp(-length(light - p) / 58.);
  if (edge.roll <= 0.) return c;
  vec3 reflected = scene(edge.normal * 48., 3.);
  c = mix(c, scene(vec2(0.), .65), .36 * edge.roll * edge.roll);
  return glassLight(c, edge, p, size, light, reflected);
}
`;

export const waterFragment = surface + `
void main() {
  bevel();
  vec2 slope = vec2(0.0);
  float caustic = 0.0;
  for (int i = 0; i < 12; ++i) {
    vec4 mark = marks[i];
    if (mark.w <= 0.0) continue;
    vec2 delta = p - mark.xy;
    float dist = max(length(delta), 0.01);
    float d = dist - 162.0 * mark.z;
    // Short waves trail the main crest. Energy falls off as the ring spreads.
    float phase = d * (0.267 - 0.00086 * d);
    float envelope = exp(-pow(abs((d + 12.0) / 35.0), 2.0)) * (1.0 - smoothstep(3.0, 24.0, d));
    float amplitude = mark.w * envelope * exp(-1.52 * mark.z) * smoothstep(0.0, 9.0, dist);
    slope += (delta / dist) * cos(phase) * amplitude;
    caustic += sin(phase) * amplitude;
  }
  slope = clamp(slope, -1.1, 1.1);
  vec2 bend = slope * 16.0;
  // Weak surface undulations remain after a wave has dissipated.
  bend += vec2(sin(p.y * 0.083 + sin(p.x * 0.06)), cos(p.x * 0.057 + 1.4 * sin(p.y * 0.12))) * 0.86;
  vec3 c = scene(bend, 0.3);
  c.r = scene(bend * 1.07, 0.3).r;
  c.b = scene(bend * 0.93, 0.3).b;
  float shine = dot(slope, vec2(-0.57, -0.82));
  c = mix(vec3(dot(c, vec3(0.22, 0.71, 0.07))), c, 0.67);
  c *= 0.93 + 0.42 * caustic + 0.30 * shine;
  c += vec3(1.0, 0.965, 0.86) * (0.6 * pow(max(0.0, shine), 3.0) + 0.21 * dot(slope, slope));
  // A smoked section on the left keeps the controls legible under the same glass.
  float smoke = 1.0 - smoothstep(0.31, 0.49, uv.x);
  vec3 satin = scene(bend, 3.6);
  c = mix(c, (0.4 * c + 0.6 * satin) * 0.145 + vec3(0.015, 0.013, 0.021), smoke);
  pixel = vec4(finish(c), 1.0);
}`;

export const rainFragment = surface + `
vec3 randomCell(vec2 cell) {
  vec3 a = fract(vec3(cell.xyx) * vec3(0.1031, 0.1030, 0.0973));
  a += dot(a, a.yzx + 33.33);
  return fract((a.xxy + a.yzz) * a.zyx);
}
float fog = 1.0;
float drop = 0.0;
vec2 curve = vec2(0.0);
float sparkle = 0.0;

void bead(vec2 delta, float r, float stretch) {
  vec2 v = delta / vec2(r, r * stretch);
  float d = length(v);
  if (d > 1.45) return;
  float aa = min(0.7, 0.51 / r);
  float inside = 1.0 - smoothstep(1.0-aa, 1.0+aa, d);
  float bright = length((v + vec2(0.32, 0.50)) * vec2(0.68, 1.0));
  float arc = length(v - vec2(0.16, 0.22));
  float rim = 1.0 - smoothstep(0.02, 0.24 + aa, abs(arc - 0.65));
  sparkle -= (1.0 - smoothstep(0.80, 1.36, length(v - vec2(0.0, 0.14)))) * 0.32;
  sparkle += (1.0 - smoothstep(0.07, 0.25 + aa, bright)) * 1.19;
  sparkle += rim * max(v.y, 0.0) * 0.88;
  if (inside > drop) {
    // A convex drop inverts the horizon. The bright arc follows the lower meniscus.
    curve = -v * (size.y * 0.48 + r * 2.0);
    drop = inside;
  }
}

void dew(float span, float scale, vec2 offset) {
  vec2 grid = (p + offset) / span;
  vec3 rng = randomCell(floor(grid));
  vec2 v = (fract(grid) - 0.5 - (rng.xy - 0.5) * 0.54) * span;
  if (rng.z < 0.36) return;
  float r = scale * (0.14 + 0.86 * pow(rng.z, 2.4));
  bead(v, r, 1.0 + 0.16 * rng.y);
}

void runner(float span, float speed, vec2 offset) {
  vec2 grid = (p + offset - vec2(0.0, clock * speed)) / vec2(span, size.y * 1.26);
  vec3 rng = randomCell(floor(grid));
  vec2 v = (fract(grid) - vec2(0.5, 0.71)) * vec2(span, size.y * 1.26);
  v.x -= (rng.x - 0.5) * 0.62 * span + 1.15 * sin(p.y * 0.076 + rng.z * 24.0);
  v.y -= sin(clock * (speed * 0.1) + 40.0 * rng.y) * 8.0 + (rng.y - 0.5) * size.y * 0.37;
  float r = mix(3.0, 5.25, rng.z);
  float trail = smoothstep(-size.y * 0.62, -4.0, v.y) * (1.0 - smoothstep(-1.0, 2.0, v.y));
  fog *= 1.0 - 1.0 * trail * (1.0 - smoothstep(0.0, r * 1.57, abs(v.x)));
  bead(v, r, 1.19 + 0.42 * rng.x);
}

void main() {
  bevel();
  float wipe = 0.0;
  for (int i = 0; i < 12; ++i) {
    vec4 mark = marks[i];
    if (mark.w <= 0.0) continue;
    float reach = 34.0 + 6.0 * mark.w;
    float cleared = 1.0 - smoothstep(0.38, 1.0, length(p - mark.xy) / reach);
    wipe = max(wipe, cleared * (1.0 - smoothstep(0.50, 3.2, mark.z)));
  }
  dew(25.0, 4.27, vec2(23.5, 5.0));
  dew(11.4, 1.78, vec2(-2.0, 1.0));
  dew(5.5, 0.62, vec2(9.5, 2.1));
  runner(57.0, 17.0, vec2(13.0, 46.0));
  runner(102.0, 26.0, vec2(21.0, -17.0));
  float quiet = 1.0 - 0.67 * (1.0 - smoothstep(0.27, 0.55, uv.x)) * (1.0 - smoothstep(0.23, 0.41, uv.y));
  float wet = quiet * (1.0 - wipe) * (1.0 - smoothstep(0.36, 0.79, uv.y));
  fog *= 1.0 - wipe;
  float mist = clamp(0.87 + 0.17 * sin(p.x * 0.041 + cos(p.y * 0.022)) + 0.09 * sin(p.y * 0.093), 0.0, 1.0);
  vec3 c = scene(vec2(0), 4.48 * fog * mist);
  c = mix(c, vec3(0.79, 0.87, 1.0), fog * (0.135 * mist + 0.075 * randomCell(floor(p * 1.7)).x));
  c = mix(c, scene(curve, 1.0) * 1.24, drop * wet);
  c += wet * sparkle;
  c *= 0.68 + 0.32 * quiet;
  float shade = smoothstep(0.34, 0.61, uv.y);
  c = mix(c, vec3(0.009, 0.014, 0.026) + scene(vec2(0), 3.25) * 0.30, 0.968 * shade);
  pixel = vec4(finish(c), 1.0);
}`;
