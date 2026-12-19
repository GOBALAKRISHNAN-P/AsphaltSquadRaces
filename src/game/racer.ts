import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

export interface RacerOutfitColors {
  helmet: number;
  top: number;
  pants?: number;
  gloves?: number;
  boots: number;
}

export interface RiderPoseParams {
  seatY: number;
  seatZ: number;
  scale: number;
  torsoLean: number;   // degrees (forward sportbike tuck)
  armPitch: number;    // degrees (negative swings arms forward/up)
  armSpread: number;   // degrees (negative pulls hands inward toward bars)
  legHipPitch: number; // degrees (negative swings thighs forward)
  kneeBend: number;    // degrees (positive bends shins BACK toward footpegs)
}

export const DEFAULT_SEATED_POSE: RiderPoseParams = {
  seatY: 0.07,
  seatZ: 0.25,
  scale: 0.96,
  torsoLean: 75,
  armPitch: -100,
  armSpread: -4,
  legHipPitch: -50,
  kneeBend: 92,
};

export interface RacerGlbRig {
  root: THREE.Group;
  model: THREE.Object3D;
  partMaterials: {
    helmet: THREE.MeshStandardMaterial[];
    top: THREE.MeshStandardMaterial[];
    pants: THREE.MeshStandardMaterial[];
    gloves: THREE.MeshStandardMaterial[];
    boots: THREE.MeshStandardMaterial[];
  };
  headMeshes: THREE.Object3D[];
  headBone: THREE.Object3D | null;
  neckBone: THREE.Object3D | null;
  bones: Record<string, THREE.Object3D>;
  bindQuats: Record<string, THREE.Quaternion>;
  setHeadVisible: (visible: boolean) => void;
  setOutfitColors: (colors: RacerOutfitColors) => void;
  applySeatedPoseParams: (params: RiderPoseParams) => void;
}

const TARGET_RACER_HEIGHT = 1.78;
const REQUIRED_BONES = ['Hips', 'Spine', 'LeftArm', 'LeftForeArm', 'RightArm', 'RightForeArm', 'LeftUpLeg', 'LeftLeg', 'RightUpLeg', 'RightLeg'];

let cachedRacerTemplate: THREE.Group | null = null;
let racerLoadPromise: Promise<THREE.Group> | null = null;

export function disposeObject3D(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      mats.forEach((m) => {
        if (m && typeof m.dispose === 'function') m.dispose();
      });
    }
  });
}

function collectRigBones(root: THREE.Object3D): Record<string, THREE.Object3D> {
  const map: Record<string, THREE.Object3D> = {};
  root.traverse((obj) => {
    if (!obj.name) return;
    const cleaned = obj.name.replace(/^mixamorig\d*:/, '').replace(/_\d+$/, '');
    map[cleaned] = obj;
    map[obj.name] = obj;
  });
  return map;
}

export function hasValidPoseableRig(root: THREE.Object3D): boolean {
  let skinnedCount = 0;
  root.traverse((obj) => {
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
      const sm = obj as THREE.SkinnedMesh;
      if (sm.skeleton && sm.skeleton.bones && sm.skeleton.bones.length >= 10) {
        skinnedCount++;
      }
    }
  });
  if (skinnedCount === 0) return false;
  const bones = collectRigBones(root);
  return REQUIRED_BONES.every((name) => Boolean(bones[name]));
}

export function loadRacerTemplate(): Promise<THREE.Group> {
  if (cachedRacerTemplate) return Promise.resolve(cachedRacerTemplate);
  if (racerLoadPromise) return racerLoadPromise;

  const loader = new GLTFLoader();
  racerLoadPromise = new Promise((resolve, reject) => {
    loader.load(
      '/models/racer.glb',
      (gltf: GLTF) => {
        const raw = gltf.scene;
        if (!hasValidPoseableRig(raw)) {
          racerLoadPromise = null;
          reject(new Error('racer.glb does not contain a valid poseable SkinnedMesh rig'));
          return;
        }

        const wrapper = new THREE.Group();
        const normGroup = new THREE.Group();
        normGroup.add(raw);
        normGroup.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(normGroup);
        const size = new THREE.Vector3();
        box.getSize(size);
        const height = Math.max(size.y, 0.001);
        const scale = TARGET_RACER_HEIGHT / height;
        normGroup.scale.setScalar(scale);
        normGroup.updateMatrixWorld(true);

        const scaledBox = new THREE.Box3().setFromObject(normGroup);
        const scaledCenter = new THREE.Vector3();
        scaledBox.getCenter(scaledCenter);
        normGroup.position.set(-scaledCenter.x, -scaledBox.min.y, -scaledCenter.z);

        wrapper.add(normGroup);
        wrapper.updateMatrixWorld(true);
        cachedRacerTemplate = wrapper;
        resolve(wrapper);
      },
      undefined,
      (err) => {
        racerLoadPromise = null;
        reject(err);
      }
    );
  });

  return racerLoadPromise;
}

const _qCharWorld = new THREE.Quaternion();
const _qBoneWorld = new THREE.Quaternion();
const _qParentWorld = new THREE.Quaternion();
const _qDeltaWorld = new THREE.Quaternion();
const _worldAxis = new THREE.Vector3();

function rotateBoneCharSpace(
  bone: THREE.Object3D | undefined,
  charRoot: THREE.Object3D,
  axisChar: THREE.Vector3,
  angleRad: number
): void {
  if (!bone || !bone.parent) return;
  charRoot.updateMatrixWorld(true);
  charRoot.getWorldQuaternion(_qCharWorld);
  _worldAxis.copy(axisChar).normalize().applyQuaternion(_qCharWorld);
  _qDeltaWorld.setFromAxisAngle(_worldAxis, angleRad);
  bone.getWorldQuaternion(_qBoneWorld);
  _qBoneWorld.premultiply(_qDeltaWorld);
  bone.parent.getWorldQuaternion(_qParentWorld);
  bone.quaternion.copy(_qParentWorld.invert().multiply(_qBoneWorld));
  bone.updateMatrixWorld(true);
}

const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const DEG = Math.PI / 180;

function resetToBindPose(bones: Record<string, THREE.Object3D>, bindQuats: Record<string, THREE.Quaternion>): void {
  Object.keys(bindQuats).forEach((k) => {
    if (bones[k]) bones[k].quaternion.copy(bindQuats[k]);
  });
}

/**
 * Applies exact calibrated sportbike tuck pose from RiderPoseParams (restores bind pose first so
 * live F9 slider adjustments never drift or accumulate error!).
 */
function applySeatedPoseInternal(
  bones: Record<string, THREE.Object3D>,
  bindQuats: Record<string, THREE.Quaternion>,
  charRoot: THREE.Object3D,
  params: RiderPoseParams
): void {
  charRoot.rotation.set(0, 0, 0);
  charRoot.position.set(0, 0, 0);
  charRoot.scale.setScalar(1);
  resetToBindPose(bones, bindQuats);
  charRoot.updateMatrixWorld(true);

  const leanRad = params.torsoLean * DEG;
  const armPitchRad = params.armPitch * DEG;
  const armSpreadRad = params.armSpread * DEG;
  const legHipRad = params.legHipPitch * DEG;
  const kneeRad = params.kneeBend * DEG;

  // 1. Sportbike forward torso tuck across Spine / Spine1 / Spine2
  rotateBoneCharSpace(bones['Spine'], charRoot, AXIS_X, leanRad * 0.40);
  rotateBoneCharSpace(bones['Spine1'], charRoot, AXIS_X, leanRad * 0.35);
  rotateBoneCharSpace(bones['Spine2'], charRoot, AXIS_X, leanRad * 0.25);

  // 2. Counter-pitch Neck & Head straight level looking down the highway
  rotateBoneCharSpace(bones['Neck'], charRoot, AXIS_X, -leanRad * 0.46);
  rotateBoneCharSpace(bones['Head'], charRoot, AXIS_X, -leanRad * 0.44);

  // 3. Arms angled forward & slightly outward/inward to grip the clip-on handlebars
  rotateBoneCharSpace(bones['LeftArm'], charRoot, AXIS_X, armPitchRad);
  rotateBoneCharSpace(bones['LeftArm'], charRoot, AXIS_Z, armSpreadRad);
  rotateBoneCharSpace(bones['LeftArm'], charRoot, AXIS_Y, -0.18);
  rotateBoneCharSpace(bones['LeftForeArm'], charRoot, AXIS_X, -0.22);
  rotateBoneCharSpace(bones['LeftForeArm'], charRoot, AXIS_Y, -0.14);

  rotateBoneCharSpace(bones['RightArm'], charRoot, AXIS_X, armPitchRad);
  rotateBoneCharSpace(bones['RightArm'], charRoot, AXIS_Z, -armSpreadRad);
  rotateBoneCharSpace(bones['RightArm'], charRoot, AXIS_Y, 0.18);
  rotateBoneCharSpace(bones['RightForeArm'], charRoot, AXIS_X, -0.22);
  rotateBoneCharSpace(bones['RightForeArm'], charRoot, AXIS_Y, 0.14);

  // 4. Legs: thighs forward hugging tank flanks, knees bent & shins BACK onto rear footpegs!
  rotateBoneCharSpace(bones['LeftUpLeg'], charRoot, AXIS_X, legHipRad);
  rotateBoneCharSpace(bones['LeftUpLeg'], charRoot, AXIS_Z, 0.28);
  rotateBoneCharSpace(bones['LeftLeg'], charRoot, AXIS_X, kneeRad);
  rotateBoneCharSpace(bones['LeftFoot'], charRoot, AXIS_X, -0.30);

  rotateBoneCharSpace(bones['RightUpLeg'], charRoot, AXIS_X, legHipRad);
  rotateBoneCharSpace(bones['RightUpLeg'], charRoot, AXIS_Z, -0.28);
  rotateBoneCharSpace(bones['RightLeg'], charRoot, AXIS_X, kneeRad);
  rotateBoneCharSpace(bones['RightFoot'], charRoot, AXIS_X, -0.30);

  // 5. Place facing down the highway (-Z) with calibrated seat Y, seat Z, and scale
  charRoot.rotation.set(0, Math.PI, 0);
  charRoot.scale.setScalar(params.scale);
  charRoot.position.set(0, params.seatY, params.seatZ);
  charRoot.updateMatrixWorld(true);
}

export interface CreateRacerOpts {
  mode: 'standing' | 'seated';
  outfit: RacerOutfitColors;
  poseParams?: RiderPoseParams;
}

export function instantiateRacerFromTemplate(
  template: THREE.Group,
  opts: CreateRacerOpts
): RacerGlbRig {
  const cloned = SkeletonUtils.clone(template);
  const root = new THREE.Group();
  root.userData.isRiderRoot = true;

  const partMaterials: RacerGlbRig['partMaterials'] = {
    helmet: [],
    top: [],
    pants: [],
    gloves: [],
    boots: [],
  };
  const headMeshes: THREE.Object3D[] = [];

  cloned.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh && !(obj as THREE.SkinnedMesh).isSkinnedMesh) return;
    const mesh = obj as THREE.Mesh;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;

    const rawName = (mesh.name || '').toLowerCase();
    const origMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const matName = (origMat?.name || '').toLowerCase();

    const mat = (origMat ? origMat.clone() : new THREE.MeshStandardMaterial()) as THREE.MeshStandardMaterial;
    mat.needsUpdate = true;

    const isHeadwear = /headwear|helmet|visor|hat|cap/.test(rawName) || /headwear|helmet|visor/.test(matName);
    const isHeadPart = isHeadwear || /head|eye|teeth|mouth|hair|beard/.test(rawName) || /skin|eye|teeth/.test(matName);
    const isBoots = /footwear|boot|shoe/.test(rawName) || /footwear|boot|shoe/.test(matName);
    const isPants = /bottom|pant|leg|trouser/.test(rawName) || /bottom|pant/.test(matName);
    const isGloves = /glove|hand/.test(rawName) || /glove/.test(matName);
    const isTop = /top|jacket|shirt|suit|outfit_top|body/.test(rawName) || /outfit_top|jacket|suit/.test(matName);

    if (isHeadPart) headMeshes.push(mesh);

    if (isHeadwear) {
      mat.roughness = 0.24;
      mat.metalness = 0.22;
      mat.color.setHex(opts.outfit.helmet);
      partMaterials.helmet.push(mat);
    } else if (isBoots) {
      mat.roughness = 0.42;
      mat.metalness = 0.18;
      mat.color.setHex(opts.outfit.boots);
      partMaterials.boots.push(mat);
    } else if (isPants) {
      mat.roughness = 0.55;
      mat.metalness = 0.12;
      mat.color.setHex(opts.outfit.pants ?? 0x20242c);
      partMaterials.pants.push(mat);
    } else if (isGloves) {
      mat.roughness = 0.48;
      mat.metalness = 0.16;
      mat.color.setHex(opts.outfit.gloves ?? opts.outfit.helmet);
      partMaterials.gloves.push(mat);
    } else if (isTop) {
      mat.roughness = 0.44;
      mat.metalness = 0.18;
      mat.color.setHex(opts.outfit.top);
      partMaterials.top.push(mat);
    }

    mesh.material = mat;
  });

  cloned.rotation.set(0, 0, 0);
  cloned.updateMatrixWorld(true);

  const bones = collectRigBones(cloned);
  const headBone = bones['Head'] || null;
  const neckBone = bones['Neck'] || null;

  // Snapshot exact rest/bind quaternions so live F9 slider tuning never accumulates drift!
  const bindQuats: Record<string, THREE.Quaternion> = {};
  Object.keys(bones).forEach((k) => {
    bindQuats[k] = bones[k].quaternion.clone();
  });

  if (opts.mode === 'standing') {
    // Clean, relaxed, natural Wolf3D A-pose facing straight forward toward Lobby camera
    cloned.rotation.set(0, 0, 0);
  } else {
    applySeatedPoseInternal(bones, bindQuats, cloned, opts.poseParams || DEFAULT_SEATED_POSE);
  }

  root.add(cloned);

  return {
    root,
    model: cloned,
    partMaterials,
    headMeshes,
    headBone,
    neckBone,
    bones,
    bindQuats,
    setHeadVisible(visible: boolean) {
      for (let i = 0; i < headMeshes.length; i++) {
        headMeshes[i].visible = visible;
      }
      if (headBone) {
        headBone.scale.setScalar(visible ? 1 : 0.001);
      }
    },
    setOutfitColors(colors: RacerOutfitColors) {
      partMaterials.helmet.forEach((m) => { m.color.setHex(colors.helmet); m.needsUpdate = true; });
      partMaterials.top.forEach((m) => { m.color.setHex(colors.top); m.needsUpdate = true; });
      partMaterials.pants.forEach((m) => { m.color.setHex(colors.pants ?? 0x20242c); m.needsUpdate = true; });
      partMaterials.gloves.forEach((m) => { m.color.setHex(colors.gloves ?? colors.helmet); m.needsUpdate = true; });
      partMaterials.boots.forEach((m) => { m.color.setHex(colors.boots); m.needsUpdate = true; });
    },
    applySeatedPoseParams(params: RiderPoseParams) {
      applySeatedPoseInternal(bones, bindQuats, cloned, params);
    },
  };
}
