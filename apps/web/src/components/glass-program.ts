// Positions, wave speed and radii use CSS pixels so the optics are independent of DPR.
const glassVertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 point = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  uv = vec2(point.x, 1.0 - point.y);
  gl_Position = vec4(2.0 * point - 1.0, 0.0, 1.0);
}`;

/** Without a web photograph only the curved perimeter samples a neutral reflection. */
export function glassProgram(gl: WebGL2RenderingContext, image: HTMLImageElement | null, fragment: string) {
  const program = gl.createProgram();
  if (!program) return;
  const attach = (type: number, code: string) => {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  };
  attach(gl.VERTEX_SHADER, glassVertex);
  attach(gl.FRAGMENT_SHADER, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  if (image) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  } else {
    // The native view supplies the backdrop. Keep the sampler complete without loading a photo.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([52, 72, 94, 255]));
  }
  gl.generateMipmap(gl.TEXTURE_2D);
  const loc = (name: string) => gl.getUniformLocation(program, name);
  return {
    loc,
    dispose() {
      gl.deleteTexture(texture);
      gl.deleteProgram(program);
    },
  };
}
