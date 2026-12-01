/*
 * headlight.js – Billyktor som lyser upp marken framför bilen.
 *
 * Marken, vägarna och broarna har obelysta material (MeshBasic), så lyktorna räknas i deras shader:
 * en ljuskägla (~±25°) från bilen, som avtar med avståndet (räckvidd ~50 m) och bara träffar ytor i
 * ungefär bilens höjd. Ljuset tas från ytans egen färg (flygbilden), inte från den mörka nattonen –
 * så asfalten blir grå och gräset grönt i skenet, som i verkligheten.
 */
import * as THREE from '../../lib/three/three.module.js';

// Kratrar (craters.js): marken slänger bort sina pixlar inom (x, y, z, radie) – skålen under syns
export const CRATER_MAX = 16;
export const craterUniforms = { uCrater: { value: Array.from({ length: CRATER_MAX }, () => new THREE.Vector4()) } };
// Vägar och markeringar: borta i kratern (marken under har sänkts)
const CRATER_CUT = `
  for (int i = 0; i < ${CRATER_MAX}; i++) {
    vec4 c = uCrater[i];
    if (c.w > 0.0) {
      vec3 cd = vHeadW - c.xyz;
      if (dot(cd.xz, cd.xz) < c.w * c.w * 1.1 && abs(cd.y) < c.w * 0.6 + 2.0) discard;
    }
  }`;
const CRATER_NOISE = `
float crHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float crNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(crHash(i), crHash(i + vec2(1.0, 0.0)), f.x), mix(crHash(i + vec2(0.0, 1.0)), crHash(i + vec2(1.0, 1.0)), f.x), f.y);
}`;
// Marken i kratern: brun jord med grus och klumpar, sotig mot mitten, kanten tonas in i flygbilden.
// Skuggningen (vertexfärgen: terrängens bakade ljus och kraterns lutning) och dygnets ljus behålls.
const CRATER_SOIL = `
  {
    float soil = 0.0, burn = 0.0;
    for (int i = 0; i < ${CRATER_MAX}; i++) {
      vec4 c = uCrater[i];
      if (c.w > 0.0 && abs(vHeadW.y - c.y) < c.w * 0.6 + 2.0) {
        float t = length(vHeadW.xz - c.xz) / c.w;
        soil = max(soil, 1.0 - smoothstep(0.95, 1.3, t + 0.12 * (crNoise(vHeadW.xz * 0.9) - 0.5)));
        burn = max(burn, 1.0 - smoothstep(0.0, 0.75, t));
      }
    }
    if (soil > 0.0) {
      vec2 w = vHeadW.xz;
      float n1 = crNoise(w * 1.3), n2 = crNoise(w * 6.0), gr = step(0.8, crHash(floor(w * 8.0)));
      vec3 dirt = mix(vec3(0.33, 0.25, 0.17), vec3(0.47, 0.37, 0.27), n1) * (0.82 + 0.36 * n2);
      dirt = mix(dirt, vec3(0.52, 0.5, 0.46) * (0.8 + 0.4 * n2), gr * 0.75);
      dirt *= 1.0 - 0.5 * burn * (0.7 + 0.3 * n2);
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
    Object.assign(sh.uniforms, headlightUniforms, craterUniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\nvHeadW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;\nuniform vec3 uHeadPos;\nuniform vec2 uHeadDir;\nuniform float uHead;\nuniform vec4 uCrater[' + CRATER_MAX + '];' + (crater === 'ground' ? CRATER_NOISE : ''))
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n' + (crater === 'cut' ? CRATER_CUT : ''))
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
