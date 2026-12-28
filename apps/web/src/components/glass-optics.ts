// Beyond the falloff of the local highlight, independent of viewport size.
export const inactiveLight = -1024;

// Shared by the reading panes and the two smaller weather panes. All distances
// are in CSS pixels. Only the clear shoulder of the glass bends the background.
export const glassOptics = `
struct GlassEdge {
  float depth;
  vec2 normal;
  float roll;
  float cosine;
  vec2 bend;
};

GlassEdge glassEdge(vec2 d, vec2 halfSize, float radius) {
  vec2 q = abs(d) - halfSize + radius;
  vec2 corner = max(q, 0.);
  float arc = length(corner);
  float depth = radius - arc - min(max(q.x, q.y), 0.);
  float width = min(.54 * radius, 9.);
  if (depth >= width || width <= 0.) return GlassEdge(depth, vec2(0.), 0., 1., vec2(0.));
  vec2 normal = sign(d) * corner / max(arc, .0001);
  float roll = clamp(1. - depth / width, 0., 1.);
  // The tangent flattens smoothly towards the face. Follow the transmitted
  // ray to the back of the glass (air to glass, index of refraction 1.5).
  float sine = roll * roll;
  float cosine = sqrt(max(0., 1. - sine * sine));
  vec3 ray = refract(vec3(0., 0., -1.), vec3(normal * sine, cosine), 1. / 1.5);
  vec2 bend = ray.xy * (1.28 * width / -ray.z);
  return GlassEdge(depth, normal, roll, cosine, bend);
}

vec3 glassLight(vec3 c, GlassEdge edge, vec2 p, vec2 extent, vec2 pointer, vec3 reflected) {
  // The soft light above the window has a fixed position in the scene. The
  // pointer adds a local glint without changing the light on distant panes.
  vec2 windowRay = extent * vec2(-.09, -.16) - p;
  float facing = dot(edge.normal, normalize(windowRay));
  vec2 delta = pointer - p;
  float glint = exp(-length(delta) / 77.);
  float key = pow(max(0., facing), 3.);
  float fill = max(0., dot(edge.normal, normalize(extent * vec2(1.12, .52) - p)));
  float back = smoothstep(.12, 1., -facing);
  float fresnel = .04 + .96 * pow(1. - edge.cosine, 5.);
  float rim = exp(-max(0., edge.depth) * 1.47);
  vec3 sky = mix(reflected, vec3(.92, .97, 1.), .22 + .74 * key);
  c = mix(c, sky, edge.roll * fresnel);
  c *= 1. - (.03 + .25 * back) * pow(edge.roll, 7.);
  c += vec3(.91, .96, 1.) * (.048 + 1.13 * key + .57 * pow(fill, 8.) + .78 * glint) * rim;
  // Light collected by the curved back face falls just inside the shaded side.
  c += mix(reflected, vec3(.78, .9, 1.), .44) * back * .19
     * exp(-abs(edge.depth - 1.85) * 1.55);
  return c;
}
`;
