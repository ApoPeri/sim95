// Averages several moments into one picture, in linear light, as an open shutter does: what
// moves between them comes out blurred along its path. Runs on the graphics card, in a context
// of its own so that the view's is left alone.
const VERTEX = `#version 300 es
in vec2 corner; out vec2 at; void main() { at = corner * 0.5 + 0.5; gl_Position = vec4(corner, 0.0, 1.0); }`;
const ADD = `#version 300 es
precision highp float; uniform sampler2D picture; uniform float share; in vec2 at; out vec4 light;
void main() { light = vec4(pow(texture(picture, at).rgb, vec3(2.2)) * share, 1.0); }`;
const SHOW = `#version 300 es
precision highp float; uniform sampler2D picture; in vec2 at; out vec4 colour;
void main() { colour = vec4(pow(texture(picture, at).rgb, vec3(1.0 / 2.2)), 1.0); }`;

export class FrameGather {
  readonly canvas: OffscreenCanvas;
  private readonly gl: WebGL2RenderingContext;
  private readonly add: WebGLProgram;
  private readonly show: WebGLProgram;
  private readonly picture: WebGLTexture;
  private readonly sum: WebGLTexture;
  private readonly target: WebGLFramebuffer;
  private readonly share: WebGLUniformLocation | null;

  constructor(width: number, height: number) {
    this.canvas = new OffscreenCanvas(width, height);
    const gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true });
    if (!gl?.getExtension("EXT_color_buffer_float")) throw new Error("motion blur needs a graphics card with floating-point pictures");
    this.gl = gl;
    this.add = this.program(ADD);
    this.show = this.program(SHOW);
    this.share = gl.getUniformLocation(this.add, "share");
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.picture = this.texture();
    this.sum = this.texture();
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, width, height);
    this.target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sum, 0);
    gl.viewport(0, 0, width, height);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  }

  private texture(): WebGLTexture {
    const { gl } = this, texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const [name, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, name, value);
    return texture;
  }
  private program(fragment: string): WebGLProgram {
    const { gl } = this, program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, "corner");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "motion blur is unavailable");
    return program;
  }

  /** Adds moment `index` of `count`; the first clears what was there. */
  gather(source: HTMLCanvasElement, index: number, count: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    if (index === 0) { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
    gl.bindTexture(gl.TEXTURE_2D, this.picture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.useProgram(this.add);
    gl.uniform1f(this.share, 1 / count);
    gl.enable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (index < count - 1) return;
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, this.sum);
    gl.useProgram(this.show);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  dispose(): void { this.gl.getExtension("WEBGL_lose_context")?.loseContext(); }
}
