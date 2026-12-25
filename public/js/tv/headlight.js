/*
 * headlight.js – Billyktor som lyser upp marken framför bilen.
 *
 * Marken, vägarna och broarna har obelysta material (MeshBasic), så lyktorna räknas i deras shader:
 * en ljuskägla (~±25°) från bilen, som avtar med avståndet (räckvidd ~50 m) och bara träffar ytor i
 * ungefär bilens höjd. Ljuset tas från ytans egen färg (flygbilden), inte från den mörka nattonen –
 * så asfalten blir grå och gräset grönt i skenet, som i verkligheten.
 */
import * as THREE from '../../lib/three/three.module.js';

// Kratrar (craters.js): klot (x, y, z, radie) där jorden sprängts bort
export const CRATER_MAX = 64;
export const craterUniforms = { uCrater: { value: Array.from({ length: CRATER_MAX }, () => new THREE.Vector4()) }, uCraterN: { value: 0 } };
// Vägar och markeringar: borta inne i kloten
const CRATER_CUT = `
  for (int i = 0; i < ${CRATER_MAX}; i++) {
    if (i >= uCraterN) break;
    vec4 c = uCrater[i];
    if (length(vHeadW - c.xyz) < c.w * 1.02) discard;
  }`;
// Tunnlar (tunnels.js): raka bitar av rören, [x, golv, z, halva bredden] och [x, golv, z, höjd]. Marken inne i dem
// klipps bort (bara i rutor med TUNNEL_CUT: vid mynningarna)
export const TUNNEL_MAX = 48;
const vec4s = () => Array.from({ length: TUNNEL_MAX }, () => new THREE.Vector4());
export const tunnelUniforms = { uTunA: { value: vec4s() }, uTunB: { value: vec4s() }, uTunN: { value: 0 } };
export const TUNNEL_DECL = `
#ifdef TUNNEL_CUT
uniform vec4 uTunA[${TUNNEL_MAX}];
uniform vec4 uTunB[${TUNNEL_MAX}];
uniform int uTunN;
#endif
`;
// w: variabeln med läget i världen, top: höjden över golvet (b.w: rörets, eller mycket i skärningen framför)
export const tunnelDiscard = (w, top) => `
#ifdef TUNNEL_CUT
  for (int i = 0; i < ${TUNNEL_MAX}; i++) {
    if (i >= uTunN) break;
    vec4 a = uTunA[i], b = uTunB[i];
    vec2 e = b.xz - a.xz, p = ${w}.xz - a.xz;
    float l2 = dot(e, e), t = dot(p, e) / l2;
    if (t < -0.01 || t > 1.01) continue;
    float h = ${w}.y - mix(a.y, b.y, t);
    if (abs(p.x * e.y - p.y * e.x) < a.w * sqrt(l2) && h > -2.0 && h < ${top}) discard;
  }
#endif
`;
const TUNNEL_DISCARD = tunnelDiscard('vHeadW', 'b.w');
const CRATER_NOISE = `
float crHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float crNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(crHash(i), crHash(i + vec2(1.0, 0.0)), f.x), mix(crHash(i + vec2(0.0, 1.0)), crHash(i + vec2(1.0, 1.0)), f.x), f.y);
}`;
// De bortsprängda ytorna: brun jord med grus och klumpar, kanten tonas in i flygbilden.
// Skuggningen (vertexfärgen: terrängens bakade ljus och kraterns lutning) och dygnets ljus behålls.
const CRATER_SOIL = `
  {
    float soil = 0.0;
    float nz = 0.14 * (crNoise(vHeadW.xz * 0.9 + vHeadW.y * 0.7) - 0.5);
    for (int i = 0; i < ${CRATER_MAX}; i++) {
      if (i >= uCraterN) break;
      vec4 c = uCrater[i];
      soil = max(soil, 1.0 - smoothstep(1.0, 1.15, length(vHeadW - c.xyz) / c.w + nz));
    }
    if (soil > 0.0) {
      vec2 w = vHeadW.xz + vHeadW.y;
      float n1 = crNoise(w * 1.3), n2 = crNoise(w * 6.0), gr = step(0.8, crHash(floor(w * 8.0)));
      vec3 dirt = mix(vec3(0.33, 0.25, 0.17), vec3(0.47, 0.37, 0.27), n1) * (0.82 + 0.36 * n2);
      dirt = mix(dirt, vec3(0.52, 0.5, 0.46) * (0.8 + 0.4 * n2), gr * 0.75);
      #ifdef USE_COLOR
        float shade = max(vColor.r, max(vColor.g, vColor.b));
      #else
        float shade = 1.0;
      #endif
      gl_FragColor.rgb = mix(gl_FragColor.rgb, dirt * shade * diffuse, soil);
    }
  }
`;

export const headlightUniforms = {
  uHeadPos: { value: new THREE.Vector3() },
  uHeadDir: { value: new THREE.Vector2(0, -1) },
  uHead: { value: 0 },
};

// crater: 'ground' = marken får jord och grus i kratrarna, 'cut' = ytan (vägar, markeringar) saknas där,
// null = inget (broar)
export function addHeadlight(mat, crater = null) {
  mat.customProgramCacheKey = () => 'headlight-' + crater;
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, headlightUniforms, craterUniforms, tunnelUniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\nvHeadW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;\nuniform vec3 uHeadPos;\nuniform vec2 uHeadDir;\nuniform float uHead;\nuniform vec4 uCrater[' + CRATER_MAX + '];\nuniform int uCraterN;' + TUNNEL_DECL + (crater === 'ground' ? CRATER_NOISE : ''))
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n' + (crater ? TUNNEL_DISCARD : '') + (crater === 'cut' ? CRATER_CUT : ''))
      .replace('#include <fog_fragment>', (crater === 'ground' ? CRATER_SOIL : '') + `
        if (uHead > 0.0) {
          vec3 hd = vHeadW - uHeadPos;
          float along = dot(hd.xz, uHeadDir);
          float side = abs(hd.x * uHeadDir.y - hd.z * uHeadDir.x);
          float cone = 1.0 - smoothstep(0.22, 0.5, side / max(along, 0.3));
          float range = smoothstep(0.5, 3.0, along) * (1.0 - smoothstep(30.0, 55.0, along));
          float level = 1.0 - smoothstep(3.0, 9.0, abs(hd.y));
          float k = uHead * cone * range * level * (60.0 / (60.0 + along * along * 0.35));
          vec3 alb = gl_FragColor.rgb / max(diffuse, vec3(0.04));
          gl_FragColor.rgb += min(alb, vec3(1.0)) * vec3(1.0, 0.93, 0.8) * k * 0.85;
        }
        #include <fog_fragment>`);
  };
  mat.needsUpdate = true;
  return mat;
}
