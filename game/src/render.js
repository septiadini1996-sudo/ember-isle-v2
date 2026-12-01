// Renderer for EMBER ISLE v2: hand-written WebGL, no library. One shader, flat
// shaded low-poly geometry, day/night sky, fog, and a warm fire glow. The whole
// island is built once from the seeded world; creatures, the player, fire and
// the rescue ship are rebuilt every frame from the live simulation state.
import { WORLD, PALETTE } from './config.js';
import { mulberry32 } from './random.js';

// ---- tiny mat4 helpers (column-major, like WebGL expects) ------------------
function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}
function mat4Multiply(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
function mat4Perspective(fovY, aspect, near, far) {
  const f = 1 / Math.tan(fovY / 2);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
}
function mat4LookAt(eye, center, up) {
  const zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
  let zl = Math.hypot(zx, zy, zz); const z = [zx / zl, zy / zl, zz / zl];
  let xx = up[1] * z[2] - up[2] * z[1], xy = up[2] * z[0] - up[0] * z[2], xz = up[0] * z[1] - up[1] * z[0];
  let xl = Math.hypot(xx, xy, xz); xx /= xl; xy /= xl; xz /= xl;
  const yx = z[1] * xz - z[2] * xy, yy = z[2] * xx - z[0] * xz, yz = z[0] * xy - z[1] * xx;
  // Column-major view matrix: the view is R^T with R's columns the camera
  // axes, so the flat array's first column is (x.x, y.x, z.x).
  return [xx, yx, z[0], 0, xy, yy, z[1], 0, xz, yz, z[2], 0, -(xx * eye[0] + xy * eye[1] + xz * eye[2]), -(yx * eye[0] + yy * eye[1] + yz * eye[2]), -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]), 1];
}
function rotY(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}
function xform(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

// ---- mesh builder: flat-shaded triangles ---------------------------------
class Mesh {
  constructor() { this.pos = []; this.nor = []; this.col = []; this.glow = []; }
  tri(a, b, c, color, glow = 0) {
    this.triC(a, b, c, color, color, color, glow);
  }
  // Triangle with a colour per vertex: the soft edge of a glow or a puff.
  triC(a, b, c, ca, cb, cc, glow = 0) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    n = [n[0] / l, n[1] / l, n[2] / l];
    const pts = [[a, ca], [b, cb], [c, cc]];
    for (const [p, col] of pts) {
      this.pos.push(p[0], p[1], p[2]);
      this.nor.push(n[0], n[1], n[2]);
      this.col.push(col[0], col[1], col[2]);
      this.glow.push(glow);
    }
  }
  // Camera-facing radial fan: bright centre fading to an edge colour, so a
  // glow or a smoke puff has no hard square edge. `right`/`up` are the
  // camera axes; the fan always faces the viewer.
  fan(cx, cy, cz, r, right, up, centerCol, edgeCol, glow = 0, seg = 12) {
    const c = [cx, cy, cz];
    const ring = [];
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      ring.push([
        cx + (right[0] * ca + up[0] * sa) * r,
        cy + (right[1] * ca + up[1] * sa) * r,
        cz + (right[2] * ca + up[2] * sa) * r,
      ]);
    }
    for (let i = 0; i < seg; i++) {
      this.triC(c, ring[i], ring[(i + 1) % seg], centerCol, edgeCol, edgeCol, glow);
    }
  }
  quad(a, b, c, d, color, glow = 0) { this.tri(a, b, c, color, glow); this.tri(a, c, d, color, glow); }
  // Axis-aligned box centred at (cx,cy,cz) with size (sx,sy,sz), rotated rotY.
  box(cx, cy, cz, sx, sy, sz, color, rot = 0, glow = 0) {
    const m = rotY(rot);
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    const corners = [
      [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
      [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
    ].map(([x, y, z]) => { const p = xform(m, x, y, z); return [p[0] + cx, p[1] + cy, p[2] + cz]; });
    const faces = [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]];
    for (const [a, b, c, d] of faces) this.quad(corners[a], corners[b], corners[c], corners[d], color, glow);
  }
  // Cone with apex at (cx, cy + h, cz), base radius r, n sides.
  cone(cx, cy, cz, r, h, color, sides = 7, glow = 0) {
    const base = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      base.push([cx + Math.cos(a) * r, cy, cz + Math.sin(a) * r]);
    }
    const apex = [cx, cy + h, cz];
    for (let i = 0; i < sides; i++) {
      this.tri(apex, base[(i + 1) % sides], base[i], color, glow);
    }
    // Base cap.
    for (let i = 1; i < sides - 1; i++) this.tri(base[0], base[i], base[i + 1], color, glow);
  }
  // Vertical cylinder, n sides.
  cyl(cx, cy, cz, r, h, color, sides = 8, glow = 0) {
    const top = [], bot = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      top.push([cx + Math.cos(a) * r, cy + h, cz + Math.sin(a) * r]);
      bot.push([cx + Math.cos(a) * r, cy, cz + Math.sin(a) * r]);
    }
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      this.quad(bot[i], bot[j], top[j], top[i], color, glow);
    }
    for (let i = 1; i < sides - 1; i++) this.tri(top[0], top[i + 1], top[i], color, glow);
    for (let i = 1; i < sides - 1; i++) this.tri(bot[0], bot[i], bot[i + 1], color, glow);
  }
  // Low-poly sphere: lat/long bands.
  sphere(cx, cy, cz, r, color, glow = 0, lat = 5, lon = 7) {
    const pts = [];
    for (let i = 0; i <= lat; i++) {
      const phi = (i / lat) * Math.PI;
      const row = [];
      for (let j = 0; j < lon; j++) {
        const th = (j / lon) * Math.PI * 2;
        row.push([cx + Math.sin(phi) * Math.cos(th) * r, cy + Math.cos(phi) * r, cz + Math.sin(phi) * Math.sin(th) * r]);
      }
      pts.push(row);
    }
    for (let i = 0; i < lat; i++) {
      for (let j = 0; j < lon; j++) {
        const j2 = (j + 1) % lon;
        if (i === 0) this.tri(pts[0][j], pts[1][j2], pts[1][j], color, glow);
        else if (i === lat - 1) this.tri(pts[lat][j], pts[lat - 1][j], pts[lat - 1][j2], color, glow);
        else { this.quad(pts[i][j], pts[i][j2], pts[i + 1][j2], pts[i + 1][j], color, glow); }
      }
    }
  }
  // Camera-facing quad (billboard) for glows, smoke, sun and moon.
  billboard(cx, cy, cz, size, right, up, color, glow = 0, squash = 1) {
    const rx = right[0] * size / 2, ry = right[1] * size / 2, rz = right[2] * size / 2;
    const ux = up[0] * size / 2 * squash, uy = up[1] * size / 2 * squash, uz = up[2] * size / 2 * squash;
    const a = [cx - rx - ux, cy - ry - uy, cz - rz - uz];
    const b = [cx + rx - ux, cy + ry - uy, cz + rz - uz];
    const c = [cx + rx + ux, cy + ry + uy, cz + rz + uz];
    const d = [cx - rx + ux, cy - ry + uy, cz - rz + uz];
    this.quad(a, b, c, d, color, glow);
  }
  get count() { return this.pos.length / 3; }
}

const VERT = `
attribute vec3 aPos; attribute vec3 aNor; attribute vec3 aCol; attribute float aGlow;
uniform mat4 uMVP; uniform vec3 uSunDir; uniform vec3 uSunCol; uniform vec3 uAmb;
varying vec3 vCol; varying float vGlow; varying float vDist;
void main() {
  vec4 wp = vec4(aPos, 1.0);
  vec4 cp = uMVP * wp;
  gl_Position = cp;
  float diff = max(dot(normalize(aNor), normalize(uSunDir)), 0.0);
  vCol = aCol * (uAmb + uSunCol * diff);
  vGlow = aGlow;
  vDist = cp.z;
}`;
const FRAG = `
precision mediump float;
varying vec3 vCol; varying float vGlow; varying float vDist;
uniform vec3 uFogCol; uniform float uFogDen; uniform float uAlpha;
void main() {
  vec3 col = vCol * (1.0 + vGlow * 1.5);
  float fog = 1.0 - exp(-uFogDen * uFogDen * vDist * vDist);
  col = mix(col, uFogCol, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col, uAlpha);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
  return sh;
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL unavailable');
    this.gl = gl;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    this.prog = prog;
    this.loc = {
      pos: gl.getAttribLocation(prog, 'aPos'),
      nor: gl.getAttribLocation(prog, 'aNor'),
      col: gl.getAttribLocation(prog, 'aCol'),
      glow: gl.getAttribLocation(prog, 'aGlow'),
      mvp: gl.getUniformLocation(prog, 'uMVP'),
      sunDir: gl.getUniformLocation(prog, 'uSunDir'),
      sunCol: gl.getUniformLocation(prog, 'uSunCol'),
      amb: gl.getUniformLocation(prog, 'uAmb'),
      fogCol: gl.getUniformLocation(prog, 'uFogCol'),
      fogDen: gl.getUniformLocation(prog, 'uFogDen'),
      alpha: gl.getUniformLocation(prog, 'uAlpha'),
    };
    this.buf = gl.createBuffer();
    this.staticMesh = null;
    this.stars = [];
    const sr = mulberry32(99);
    for (let i = 0; i < 90; i++) {
      const a = sr() * Math.PI * 2, e = 0.25 + sr() * 1.1;
      this.stars.push([Math.cos(a) * Math.cos(e) * 220, Math.sin(e) * 220, Math.sin(a) * Math.cos(e) * 220, 0.5 + sr() * 1.1]);
    }
  }

  buildStatic(world) {
    const m = new Mesh();
    const g = WORLD.grid;
    const half = WORLD.size / 2;
    // Terrain: coloured by height and zone.
    for (let ix = 0; ix < g; ix++) {
      for (let iz = 0; iz < g; iz++) {
        const x0 = -half + (ix / g) * WORLD.size, x1 = -half + ((ix + 1) / g) * WORLD.size;
        const z0 = -half + (iz / g) * WORLD.size, z1 = -half + ((iz + 1) / g) * WORLD.size;
        const y00 = world.heightAt(x0, z0), y10 = world.heightAt(x1, z0);
        const y01 = world.heightAt(x0, z1), y11 = world.heightAt(x1, z1);
        const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
        const r = Math.hypot(cx, cz);
        const y = (y00 + y10 + y01 + y11) / 4;
        let col;
        if (r > WORLD.shore - 3 || y < 0.9) col = PALETTE.sand;
        else if (r < 14) col = y > 3.4 ? PALETTE.emberRock : PALETTE.rock;
        else col = y > 3.2 ? PALETTE.rock : (ix + iz) % 2 === 0 ? PALETTE.grass : PALETTE.grassDry;
        // Slight per-quad shade variation so the ground reads as facets.
        const v = 0.92 + ((ix * 7 + iz * 13) % 5) * 0.02;
        col = [col[0] * v, col[1] * v, col[2] * v];
        m.quad([x0, y00, z0], [x1, y10, z0], [x1, y11, z1], [x0, y01, z1], col);
      }
    }
    // Water ring beyond the shore.
    const w = new Mesh();
    const ws = WORLD.size * 2.2;
    w.quad([-ws, WORLD.seaLevel, -ws], [ws, WORLD.seaLevel, -ws], [ws, WORLD.seaLevel, ws], [-ws, WORLD.seaLevel, ws], PALETTE.water);
    this.waterMesh = w;
    // Nodes.
    for (const n of world.nodes) {
      if (n.kind === 'tree') this.tree(m, n);
      else if (n.kind === 'rock') this.rock(m, n);
      else this.bush(m, n);
    }
    // Beacon ground: a ring of dark stones at the camp heart.
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      m.box(Math.cos(a) * 2.2, world.heightAt(Math.cos(a) * 2.2, 24 + Math.sin(a) * 2.2) + 0.25, 24 + Math.sin(a) * 2.2, 0.7, 0.5, 0.7, PALETTE.rock, a);
    }
    this.staticMesh = m;
  }

  tree(m, n) {
    const s = n.scale;
    m.cyl(n.x, n.y, n.z, 0.28 * s, 2.2 * s, PALETTE.trunk, 6);
    m.cone(n.x, n.y + 1.8 * s, n.z, 2.0 * s, 3.2 * s, PALETTE.leaf, 7);
    m.cone(n.x, n.y + 3.4 * s, n.z, 1.4 * s, 2.6 * s, PALETTE.leafDark, 7);
    m.cone(n.x, n.y + 4.8 * s, n.z, 0.85 * s, 1.9 * s, PALETTE.leaf, 7);
  }
  rock(m, n) {
    const s = n.scale;
    m.sphere(n.x, n.y + 0.5 * s, n.z, 1.1 * s, PALETTE.rock, 0, 4, 6);
    m.box(n.x + 0.4 * s, n.y + 0.25 * s, n.z - 0.3 * s, 0.9 * s, 0.5 * s, 0.8 * s, [0.52, 0.49, 0.47], n.rot);
  }
  bush(m, n) {
    const s = n.scale;
    m.sphere(n.x, n.y + 0.55 * s, n.z, 0.95 * s, PALETTE.leafDark, 0, 4, 6);
    m.sphere(n.x - 0.4 * s, n.y + 0.8 * s, n.z + 0.2 * s, 0.22 * s, [0.85, 0.15, 0.25], 0.35, 3, 4);
    m.sphere(n.x + 0.45 * s, n.y + 0.75 * s, n.z - 0.25 * s, 0.22 * s, [0.85, 0.15, 0.25], 0.35, 3, 4);
    m.sphere(n.x + 0.1 * s, n.y + 1.0 * s, n.z + 0.35 * s, 0.2 * s, [0.85, 0.15, 0.25], 0.35, 3, 4);
  }

  // Sky + sun for the current phase, from the sim clock alone.
  skyFor(state) {
    const t = state.phase === 'day' ? state.phaseT / 100 : state.phaseT / 70;
    if (state.phase === 'day') {
      if (t < 0.12) return { sky: PALETTE.skyDawn, fog: [0.85, 0.62, 0.55], sun: [1.0, 0.75, 0.5], amb: [0.42, 0.4, 0.42], sunPos: [-60, 18, -40], night: false };
      if (t > 0.88) return { sky: PALETTE.skyDusk, fog: [0.9, 0.55, 0.38], sun: [1.0, 0.55, 0.3], amb: [0.4, 0.36, 0.4], sunPos: [60, 14, -30], night: false };
      return { sky: PALETTE.skyDay, fog: PALETTE.fogDay, sun: [1.0, 0.95, 0.85], amb: [0.55, 0.55, 0.55], sunPos: [40, 90, 20], night: false };
    }
    return { sky: PALETTE.skyNight, fog: PALETTE.fogNight, sun: [0.55, 0.65, 0.95], amb: [0.24, 0.26, 0.36], sunPos: [-30, 70, 40], night: true };
  }

  drawMesh(mesh, mvp, alpha = 1) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    const stride = 10 * 4;
    const data = new Float32Array(mesh.pos.length / 3 * 10);
    for (let i = 0; i < mesh.pos.length / 3; i++) {
      data[i * 10] = mesh.pos[i * 3];
      data[i * 10 + 1] = mesh.pos[i * 3 + 1];
      data[i * 10 + 2] = mesh.pos[i * 3 + 2];
      data[i * 10 + 3] = mesh.nor[i * 3];
      data[i * 10 + 4] = mesh.nor[i * 3 + 1];
      data[i * 10 + 5] = mesh.nor[i * 3 + 2];
      data[i * 10 + 6] = mesh.col[i * 3];
      data[i * 10 + 7] = mesh.col[i * 3 + 1];
      data[i * 10 + 8] = mesh.col[i * 3 + 2];
      data[i * 10 + 9] = mesh.glow[i];
    }
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
    gl.enableVertexAttribArray(this.loc.pos);
    gl.enableVertexAttribArray(this.loc.nor);
    gl.enableVertexAttribArray(this.loc.col);
    gl.enableVertexAttribArray(this.loc.glow);
    gl.vertexAttribPointer(this.loc.pos, 3, gl.FLOAT, false, stride, 0);
    gl.vertexAttribPointer(this.loc.nor, 3, gl.FLOAT, false, stride, 12);
    gl.vertexAttribPointer(this.loc.col, 3, gl.FLOAT, false, stride, 24);
    gl.vertexAttribPointer(this.loc.glow, 1, gl.FLOAT, false, stride, 36);
    gl.uniformMatrix4fv(this.loc.mvp, false, new Float32Array(mvp));
    gl.uniform1f(this.loc.alpha, alpha);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
  }

  // Project a world point to CSS pixels in the 1280x720 play area, or null
  // when it is behind the camera. The HUD uses this for creature intent labels.
  project(x, y, z) {
    if (!this.lastMVP || !this.lastCanvas) return null;
    const m = this.lastMVP;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0.01) return null;
    const nx = cx / cw, ny = cy / cw;
    if (nx < -1.05 || nx > 1.05 || ny < -1.05 || ny > 1.05) return null;
    const rect = this.lastCanvas.getBoundingClientRect();
    return { x: (nx * 0.5 + 0.5) * rect.width, y: (0.5 - ny * 0.5) * rect.height };
  }

  render(state, cam) {
    const gl = this.gl;
    const canvas = this.canvas;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    const sky = this.skyFor(state);
    gl.clearColor(sky.sky[0], sky.sky[1], sky.sky[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const p = state.player;
    const px = p.x, pz = p.z;
    const py = state.world.heightAt(px, pz);
    let eye, center;
    if (cam.eye && cam.target) {
      // Staged shot camera: an explicit eye and target (the landing beach is
      // clear, so a shot from the south always sees the camp, never a tree).
      eye = cam.eye;
      center = cam.target;
    } else {
      // 2.5D play camera: one fixed oblique angle from the south, always.
      // It follows the castaway by TRANSLATION only — it never rotates, so
      // the island reads as a layered diorama on a 2D plane and up-screen is
      // always north. The mouse pan slides the focus a few metres (also a
      // pure translation), never an orbit.
      const dist = cam.dist ?? 15, height = cam.height ?? 12;
      const panX = cam.panX ?? 0, panZ = cam.panZ ?? 0;
      eye = [px + panX, py + height, pz + dist + panZ];
      center = [px + panX, py + 0.8, pz - 2.5 + panZ];
    }
    const view = mat4LookAt(eye, center, [0, 1, 0]);
    const proj = mat4Perspective(1.05, canvas.width / canvas.height, 0.1, 500);
    const mvp = mat4Multiply(proj, view);
    this.lastMVP = mvp;
    this.lastCanvas = canvas;
    // Camera right/up for billboards: the axes are the view matrix's rows.
    const right = [view[0], view[4], view[8]];
    const up = [view[1], view[5], view[9]];

    gl.uniform3fv(this.loc.sunDir, new Float32Array([sky.sunPos[0] / 100, sky.sunPos[1] / 100, sky.sunPos[2] / 100]));
    gl.uniform3fv(this.loc.sunCol, new Float32Array(sky.sun));
    gl.uniform3fv(this.loc.amb, new Float32Array(sky.amb));
    gl.uniform3fv(this.loc.fogCol, new Float32Array(sky.fog));
    gl.uniform1f(this.loc.fogDen, 0.0038);

    // Sun / moon disc + stars.
    const dyn = new Mesh();
    const trans = new Mesh();
    const smokeMesh = new Mesh();
    const sunCol = sky.night ? [0.9, 0.92, 1.0] : [1.0, 0.85, 0.45];
    dyn.fan(sky.sunPos[0], sky.sunPos[1], sky.sunPos[2], 7, right, up, sunCol, sunCol, 1);
    if (sky.night) {
      for (const s of this.stars) dyn.billboard(s[0], s[1], s[2], s[3], right, up, [0.9, 0.92, 1.0], 0.9);
    }

    // Structures.
    this.structures(state, dyn, trans, smokeMesh, right, up, sky);
    // Creatures.
    for (const c of state.creatures) this.creature(state, dyn, c);
    // Player.
    this.playerFigure(state, dyn, trans, right, up);
    // Rescue ship: visible once the beacon is lit on the final dawn, and in
    // the final shot. It sails in from the east, toward the smoke.
    if (state.rescued || state.shipVisible) this.ship(state, dyn, trans, right, up);

    this.drawMesh(this.staticMesh, mvp);
    this.drawMesh(dyn, mvp);
    // Water: translucent, drawn after the opaque world.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    this.drawMesh(this.waterMesh, mvp, 0.82);
    // Smoke: soft grey puffs, normal blending, edges the colour of the fog.
    this.drawMesh(smokeMesh, mvp, 0.45);
    // Fire glow: additive radial fans, black edges add nothing. The glow is
    // strong at night and a faint shimmer by day.
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    this.drawMesh(trans, mvp, sky.night ? 0.85 : 0.3);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.flush();
  }

  structures(state, dyn, trans, smokeMesh, right, up, sky) {
    const t = state.time;
    const flick = 1 + Math.sin(t * 7.3) * 0.12 + Math.sin(t * 13.1) * 0.07;
    if (state.fire.lit) {
      const f = state.fire;
      const fy = state.world.heightAt(f.x, f.z);
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        dyn.box(f.x + Math.cos(a) * 0.9, fy + 0.2, f.z + Math.sin(a) * 0.9, 0.5, 0.4, 0.5, [0.5, 0.48, 0.45], a);
      }
      dyn.box(f.x, fy + 0.35, f.z, 1.5, 0.25, 0.3, [0.4, 0.27, 0.15], 0.5);
      dyn.box(f.x, fy + 0.35, f.z, 1.5, 0.25, 0.3, [0.45, 0.3, 0.16], 1.9);
      dyn.cone(f.x, fy + 0.4, f.z, 0.75, 1.7 * flick, [1.0, 0.45, 0.08], 7, 1);
      dyn.cone(f.x, fy + 0.6, f.z, 0.4, 1.2 * flick, [1.0, 0.8, 0.25], 6, 1);
      trans.fan(f.x, fy + 1.6, f.z, 2.8 * flick, right, up, [1.0, 0.5, 0.1], [0, 0, 0], 1);
    }
    if (state.beacon.stage >= 1) {
      const b = state.beacon;
      const by = state.world.heightAt(b.x, b.z);
      const h = 1.6 + b.stage * 1.1;
      dyn.cyl(b.x, by, b.z, 1.3, 0.5, [0.5, 0.48, 0.45], 8);
      for (let i = 0; i < 3 + b.stage; i++) {
        const a = (i / (3 + b.stage)) * Math.PI;
        dyn.box(b.x, by + 0.6 + i * 0.35, b.z, 2.6, 0.3, 0.35, [0.4, 0.27, 0.15], a);
      }
      if (b.lit) {
        dyn.cone(b.x, by + 0.8 + b.stage * 0.35, b.z, 0.95, 2.2 * flick * (0.8 + b.stage * 0.2), [1.0, 0.4, 0.05], 8, 1);
        dyn.cone(b.x, by + 1.0 + b.stage * 0.35, b.z, 0.55, 1.6 * flick, [1.0, 0.8, 0.3], 7, 1);
        trans.fan(b.x, by + 2.5, b.z, 4.2, right, up, [1.0, 0.5, 0.1], [0, 0, 0], 1);
        // Smoke column: grey puffs climbing and drifting with the wind.
        for (let i = 0; i < 5; i++) {
          const sy = by + 4 + i * 2.2 + (t * 0.9 + i * 1.7) % 2.2;
          const sx = b.x + i * 0.55 * (state.weather === 'storm' ? 1.6 : 0.7) + Math.sin(t * 0.8 + i) * 0.3;
          smokeMesh.fan(sx, sy, b.z + i * 0.2, 1.1 + i * 0.45, right, up, [0.72, 0.72, 0.75], sky.fog, 0);
        }
      }
    }
    if (state.shelter.built) {
      const s = state.shelter;
      const sy = state.world.heightAt(s.x, s.z);
      dyn.box(s.x, sy + 0.9, s.z, 2.6, 0.22, 2.0, [0.45, 0.32, 0.18], 0.4);
      dyn.box(s.x - 1.1, sy + 0.55, s.z, 0.22, 1.1, 2.0, [0.4, 0.28, 0.16], 0.4);
      dyn.box(s.x + 1.1, sy + 0.55, s.z, 0.22, 1.1, 2.0, [0.4, 0.28, 0.16], 0.4);
      dyn.cone(s.x, sy + 1.0, s.z, 1.5, 1.0, [0.55, 0.42, 0.24], 4, 0);
    }
    if (state.palisade.built && state.palisade.hp > 0) {
      const f = state.fire;
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        const x = f.x + Math.cos(a) * 7.2, z = f.z + Math.sin(a) * 7.2;
        const y = state.world.heightAt(x, z);
        dyn.cyl(x, y, z, 0.14, 1.9, [0.42, 0.3, 0.17], 5);
        dyn.cone(x, y + 1.9, z, 0.16, 0.5, [0.5, 0.38, 0.2], 5);
      }
    }
    for (const s of state.snares) {
      if (!s.armed) continue;
      const y = state.world.heightAt(s.x, s.z);
      dyn.box(s.x, y + 0.15, s.z, 0.9, 0.08, 0.9, [0.6, 0.5, 0.3], 0.3);
    }
  }

  playerFigure(state, dyn, trans, right, up) {
    const p = state.player;
    const y = state.world.heightAt(p.x, p.z);
    const bob = p.moving ? Math.sin(state.time * 11) * 0.06 : 0;
    const a = p.angle;
    // Legs, torso, arms, head, straw hat — the castaway.
    dyn.box(p.x - 0.18, y + 0.35 + bob, p.z, 0.22, 0.7, 0.24, [0.22, 0.22, 0.28], a);
    dyn.box(p.x + 0.18, y + 0.35 - bob, p.z, 0.22, 0.7, 0.24, [0.22, 0.22, 0.28], a);
    dyn.box(p.x, y + 1.05, p.z, 0.62, 0.75, 0.36, [0.15, 0.45, 0.5], a);
    dyn.box(p.x - 0.42, y + 1.1, p.z, 0.16, 0.6, 0.2, [0.85, 0.65, 0.45], a);
    dyn.box(p.x + 0.42, y + 1.1, p.z, 0.16, 0.6, 0.2, [0.85, 0.65, 0.45], a);
    dyn.box(p.x, y + 1.75, p.z, 0.42, 0.4, 0.4, [0.85, 0.65, 0.45], a);
    dyn.cone(p.x, y + 1.95, p.z, 0.55, 0.35, [0.85, 0.72, 0.4], 8);
    if (p.torch) {
      const hx = p.x + Math.sin(a) * 0.5, hz = p.z + Math.cos(a) * 0.5;
      dyn.cyl(hx, y + 1.0, hz, 0.05, 0.7, [0.4, 0.27, 0.15], 5);
      dyn.cone(hx, y + 1.7, hz, 0.22, 0.55, [1.0, 0.55, 0.12], 6, 1);
      trans.fan(hx, y + 2.0, hz, 1.2, right, up, [1.0, 0.55, 0.12], [0, 0, 0], 1);
    }
    if (p.spear) {
      const hx = p.x - Math.sin(a) * 0.5, hz = p.z - Math.cos(a) * 0.5;
      dyn.cyl(hx, y + 1.3, hz, 0.05, 1.9, [0.4, 0.27, 0.15], 5);
      dyn.cone(hx, y + 2.25, hz, 0.1, 0.4, [0.75, 0.75, 0.78], 5);
    }
  }

  creature(state, dyn, c) {
    const y = c.type === 'hawk' ? state.world.heightAt(c.x, c.z) + c.y : state.world.heightAt(c.x, c.z);
    const a = Math.atan2(state.player.x - c.x, state.player.z - c.z);
    if (c.type === 'wolf') {
      const col = c.state === 'charge' ? [0.25, 0.22, 0.24] : [0.32, 0.32, 0.36];
      dyn.box(c.x, y + 0.55, c.z, 0.5, 0.55, 1.25, col, a);
      dyn.box(c.x, y + 0.85, c.z + Math.cos(a) * 0.6, 0.42, 0.4, 0.45, col, a);
      dyn.box(c.x, y + 0.8, c.z + Math.cos(a) * 0.85, 0.2, 0.18, 0.3, [0.22, 0.22, 0.24], a);
      dyn.cone(c.x - 0.14, y + 1.05, c.z + Math.cos(a) * 0.55, 0.09, 0.25, col, 4);
      dyn.cone(c.x + 0.14, y + 1.05, c.z + Math.cos(a) * 0.55, 0.09, 0.25, col, 4);
      dyn.box(c.x, y + 0.6, c.z - Math.cos(a) * 0.7, 0.16, 0.16, 0.6, col, a);
      for (const [lx, lz] of [[-0.2, 0.4], [0.2, 0.4], [-0.2, -0.4], [0.2, -0.4]]) {
        dyn.box(c.x + lx, y + 0.2, c.z + lz, 0.14, 0.4, 0.14, [0.22, 0.22, 0.24], a);
      }
      const eyeCol = c.state === 'charge' ? [1.0, 0.15, 0.1] : [1.0, 0.8, 0.2];
      dyn.box(c.x - 0.12, y + 0.92, c.z + Math.cos(a) * 0.82, 0.07, 0.07, 0.05, eyeCol, a, 0.9);
      dyn.box(c.x + 0.12, y + 0.92, c.z + Math.cos(a) * 0.82, 0.07, 0.07, 0.05, eyeCol, a, 0.9);
    } else if (c.type === 'boar') {
      const col = [0.4, 0.28, 0.18];
      dyn.box(c.x, y + 0.55, c.z, 0.62, 0.6, 1.1, col, a);
      dyn.box(c.x, y + 0.8, c.z + Math.cos(a) * 0.55, 0.45, 0.42, 0.4, col, a);
      dyn.box(c.x, y + 0.72, c.z + Math.cos(a) * 0.8, 0.24, 0.2, 0.25, [0.3, 0.2, 0.12], a);
      dyn.box(c.x - 0.14, y + 0.82, c.z + Math.cos(a) * 0.9, 0.05, 0.16, 0.05, [0.95, 0.93, 0.85], a);
      dyn.box(c.x + 0.14, y + 0.82, c.z + Math.cos(a) * 0.9, 0.05, 0.16, 0.05, [0.95, 0.93, 0.85], a);
      for (const [lx, lz] of [[-0.22, 0.35], [0.22, 0.35], [-0.22, -0.35], [0.22, -0.35]]) {
        dyn.box(c.x + lx, y + 0.2, c.z + lz, 0.15, 0.4, 0.15, [0.28, 0.19, 0.12], a);
      }
    } else if (c.type === 'crab') {
      const col = [0.9, 0.35, 0.12];
      dyn.box(c.x, y + 0.3, c.z, 0.9, 0.35, 0.7, col, a);
      dyn.box(c.x - 0.55, y + 0.3, c.z + 0.3, 0.3, 0.22, 0.25, col, a);
      dyn.box(c.x + 0.55, y + 0.3, c.z + 0.3, 0.3, 0.22, 0.25, col, a);
      for (let i = -1; i <= 1; i++) {
        dyn.box(c.x - 0.5, y + 0.12, c.z + i * 0.25, 0.08, 0.08, 0.5, [0.7, 0.25, 0.08], a + 0.6);
        dyn.box(c.x + 0.5, y + 0.12, c.z + i * 0.25, 0.08, 0.08, 0.5, [0.7, 0.25, 0.08], a - 0.6);
      }
      dyn.box(c.x - 0.15, y + 0.55, c.z + 0.3, 0.08, 0.08, 0.08, [0.1, 0.1, 0.1], a, 0.8);
      dyn.box(c.x + 0.15, y + 0.55, c.z + 0.3, 0.08, 0.08, 0.08, [0.1, 0.1, 0.1], a, 0.8);
    } else {
      // hawk, wings spread, circling above.
      const flap = Math.sin(state.time * 6 + c.x) * 0.35;
      const col = [0.18, 0.16, 0.22];
      dyn.box(c.x, y, c.z, 0.35, 0.25, 1.0, col, a);
      dyn.box(c.x - 0.9, y + flap * 0.4, c.z, 1.1, 0.08, 0.5, col, a + flap);
      dyn.box(c.x + 0.9, y - flap * 0.4, c.z, 1.1, 0.08, 0.5, col, a - flap);
      dyn.cone(c.x, y, c.z + Math.cos(a) * 0.6, 0.12, 0.35, [0.95, 0.75, 0.3], 4);
      dyn.box(c.x - 0.09, y + 0.1, c.z + Math.cos(a) * 0.45, 0.06, 0.06, 0.05, [1.0, 0.2, 0.1], a, 0.9);
      dyn.box(c.x + 0.09, y + 0.1, c.z + Math.cos(a) * 0.45, 0.06, 0.06, 0.05, [1.0, 0.2, 0.1], a, 0.9);
    }
  }

  ship(state, dyn, trans, right, up) {
    // The rescue ship sails in from the south-east, toward the beacon smoke.
    // It starts far out and closes as the rescue dawn runs on.
    const t = Math.min(1, (state.time - (state.rescueAt || state.time)) / 1 + 0.55);
    const sx = 44 - t * 28, sz = 36 - t * 8;
    const sy = WORLD.seaLevel + 0.4;
    const bob = Math.sin(state.time * 1.4) * 0.15;
    const s = 1.6; // the ship is built big so it reads from the camp
    dyn.box(sx, sy + 0.8 * s + bob, sz, 7 * s, 1.6 * s, 2.4 * s, [0.35, 0.22, 0.12], 0.3);
    dyn.box(sx, sy + 1.8 * s + bob, sz, 5.5 * s, 0.9 * s, 1.8 * s, [0.45, 0.3, 0.16], 0.3);
    dyn.cyl(sx, sy + 2.2 * s + bob, sz, 0.12 * s, 5.5 * s, [0.3, 0.2, 0.12], 6);
    dyn.box(sx, sy + 5.2 * s + bob, sz, 0.08 * s, 3.2 * s, 2.6 * s, [0.95, 0.92, 0.85], 0.3);
    dyn.cone(sx, sy + 7.8 * s + bob, sz, 0.5 * s, 0.9 * s, [0.9, 0.2, 0.15], 4);
    trans.fan(sx, sy + 2.5 * s + bob, sz, 1.5 * s, right, up, [1.0, 0.85, 0.4], [0, 0, 0], 0.7);
  }
}
