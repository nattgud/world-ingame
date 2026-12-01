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

export const headlightUniforms = {
  uHeadPos: { value: new THREE.Vector3() },
  uHeadDir: { value: new THREE.Vector2(0, -1) },
  uHead: { value: 0 },
};

export function addHeadlight(mat) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, headlightUniforms, craterUniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\nvHeadW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHeadW;\nuniform vec3 uHeadPos;\nuniform vec2 uHeadDir;\nuniform float uHead;\nuniform vec4 uCrater[' + CRATER_MAX + '];')
      // Kratrar: marken (och vägen) har ett hål där skålen ligger
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        for (int i = 0; i < ${CRATER_MAX}; i++) {
          vec4 c = uCrater[i];
          if (c.w > 0.0) {
            vec3 cd = vHeadW - c.xyz;
            if (dot(cd.xz, cd.xz) < c.w * c.w && abs(cd.y) < c.w * 0.6 + 2.0) discard;
          }
        }`)
      .replace('#include <fog_fragment>', `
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
