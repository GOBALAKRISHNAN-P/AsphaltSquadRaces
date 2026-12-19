import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { disposeObject3D, instantiateRacerFromTemplate, type RacerGlbRig, type RacerOutfitColors } from './racer.ts';

export interface BikeSkinConfig {
  id: string;
  name: string;
  rarity: string;
  desc: string;
  price: number;
  fairingColor: number;
  rimColor: number;
  neonColor: number;
  roughness: number;
  metalness: number;
  clearcoat: number;
  swatch: string;
}

export interface RacerSuitConfig {
  id: string;
  name: string;
  rarity: string;
  desc: string;
  price: number;
  jacketColor: number;
  accentColor: number;
  helmetColor: number;
  visorColor: number;
  visorEmissive: number;
  visorGlow: number;
  swatch: string;
}

export interface BikeMaterials {
  fairingMat: THREE.MeshPhysicalMaterial;
  rimMat: THREE.MeshStandardMaterial;
  neonMat: THREE.MeshStandardMaterial;
  jacketMat: THREE.MeshStandardMaterial;
  jacketAccentMat: THREE.MeshStandardMaterial;
  helmetMat: THREE.MeshPhysicalMaterial;
  visorMat: THREE.MeshPhysicalMaterial;
  tailLightMat: THREE.MeshStandardMaterial;
}

export interface RacerRig {
  root: THREE.Group;
  headGroup: THREE.Group;
}

export interface GlassCandidateEntry {
  id: string;
  label: string;
  mesh: THREE.Mesh;
  origMat: THREE.Material;
  active: boolean;
}

export interface BuiltBike {
  root: THREE.Group;
  leanGroup: THREE.Group;
  frontAssembly: THREE.Group;
  modelContainer: THREE.Group;
  riderGroup: THREE.Group;
  riderHeadGroup: THREE.Group;
  glbRacer: RacerGlbRig | null;
  rearWheelSpinNodes: THREE.Object3D[];
  frontWheelSpinNodes: THREE.Object3D[];
  rearWheelFallback: THREE.Object3D;
  frontWheelFallback: THREE.Object3D;
  bodyFairingMat: THREE.MeshStandardMaterial;
  fairingMat: THREE.MeshStandardMaterial;
  rimMat: THREE.MeshStandardMaterial;
  neonMat: THREE.MeshStandardMaterial;
  jacketMat: THREE.MeshStandardMaterial;
  jacketAccentMat: THREE.MeshStandardMaterial;
  helmetMat: THREE.MeshPhysicalMaterial;
  visorMat: THREE.MeshPhysicalMaterial;
  tailLightMat: THREE.MeshStandardMaterial;
  tailLightGlow: THREE.PointLight | null;
  tailHalo: THREE.Sprite | null;
  headlightSpot: THREE.SpotLight | null;
  headlightSpots: THREE.SpotLight[];
  nitroFlames: THREE.Mesh[];
  windscreenMat: THREE.MeshPhysicalMaterial | null;
  glassCandidates: GlassCandidateEntry[];
  glbFairingMats: Array<{ mat: THREE.MeshStandardMaterial; origColor: THREE.Color; origMetalness: number; origRoughness: number }>;
  glbInitialTintColor: number | null;
  setFairingTint: (hexColor: number | null) => void;
  usingGlb: boolean;
  cockpitAnchorLocal: THREE.Vector3;
  cockpitLookLocal: THREE.Vector3;
  applyGlbModel: (template: THREE.Group) => void;
  applyGlbRacer: (template: THREE.Group, outfit: RacerOutfitColors) => void;
}

export interface BuildBikeOptions {
  bodyColor?: number;
  fairingColor: number;
  rimColor: number;
  neonColor?: number;
  helmetColor: number;
  accentColor: number;
  labelText?: string;
  labelColor?: string;
  preserveOriginalGlb?: boolean;
  hasLights: boolean;
  shadowTexture: THREE.Texture;
  glowRedTex: THREE.Texture;
  glowWhiteTex: THREE.Texture;
  glowCyanTex: THREE.Texture;
  makeGlowSprite: (tex: THREE.Texture, colorHex: number, baseOpacity: number) => THREE.Sprite;
}

const TARGET_BIKE_LENGTH = 2.15;

// Verified material names on the new Kawasaki Ninja H2 superbike.glb for optional subtle fairing tinting only
const TINTABLE_FAIRING_MATERIALS = new Set([
  'Vt_Liu.011',
  'Vt_Liu.016',
  'Vt_Liu.012',
  'Vt_Liu.010',
  'Vt_Liu.017',
]);

// Tiny stray origin helper quads present in the exported GLB
const HIDDEN_HELPER_PREFIXES = ['Mesh_0153.rip__0', 'Mesh_0162.rip__0'];
const WINDSCREEN_PREFIX = 'Mesh_0016.rip';

// Front / Rear wheel spinning node prefixes inside superbike.glb
const FRONT_WHEEL_PREFIXES = ['Mesh_0009.rip', 'Mesh_0006.rip', 'Mesh_0014.rip'];
const REAR_WHEEL_PREFIXES = ['Mesh_0010.rip', 'Mesh_0007.rip'];

function hasAnyPrefix(name: string, prefixes: string[]): boolean {
  for (let i = 0; i < prefixes.length; i++) {
    if (name.startsWith(prefixes[i])) return true;
  }
  return false;
}

// Helper to create crisp nameplate sprite above AI bots
function createNameplateSprite(text: string, hexColor: string): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = 'rgba(11, 14, 22, 0.85)';
    ctx.fillRect(14, 10, 228, 44);
    ctx.strokeStyle = hexColor;
    ctx.lineWidth = 4;
    ctx.strokeRect(14, 10, 228, 44);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 28px "Chakra Petch", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 128, 33);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.1, 0.52, 1);
  sprite.position.set(0, 2.08, 0);
  return sprite;
}

/**
 * Shared articulated seated racer tucked properly on top of superbike.glb:
 * - Pelvis planted on seat (z = 0.28, y = 0.88)
 * - Torso leaning forward over tank toward clip-on bars
 * - Hands reaching out cleanly to handlebar grips (z = -0.58, x = ±0.29, y = 0.96)
 * - Knees gripping tank sides, boots resting on rearsets
 * - Separate headGroup so ONLY helmet/head hides in 1st-person cockpit view
 */
export function buildSeatedRacer(
  jacketMat: THREE.MeshStandardMaterial,
  jacketAccentMat: THREE.MeshStandardMaterial,
  helmetMat: THREE.MeshPhysicalMaterial,
  visorMat: THREE.MeshPhysicalMaterial,
  carbonMat: THREE.MeshStandardMaterial
): RacerRig {
  const root = new THREE.Group();
  const gloveMat = new THREE.MeshStandardMaterial({ color: 0x111419, roughness: 0.72, metalness: 0.12 });
  const bootMat = new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.62, metalness: 0.18 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: 0x181c22, roughness: 0.76, metalness: 0.08 });

  // Pelvis seated cleanly on superbike saddle
  const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.17, 0.26), pantsMat);
  pelvis.position.set(0, 0.89, 0.28);
  pelvis.castShadow = true;
  root.add(pelvis);

  // Sport-tucked torso leaning forward over fuel tank
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.165, 0.30, 6, 12), jacketMat);
  torso.scale.set(1.12, 1.0, 0.76);
  torso.position.set(0, 1.11, 0.08);
  torso.rotation.x = 0.86;
  torso.castShadow = true;
  root.add(torso);

  // Aerodynamic race hump & accent stripe along back
  const raceHump = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.20, 5, 10), jacketAccentMat);
  raceHump.scale.set(1.0, 1.0, 0.58);
  raceHump.position.set(0, 1.21, 0.16);
  raceHump.rotation.x = 0.86;
  root.add(raceHump);

  // Chest accent chevron
  const chestBand = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.10, 0.04), jacketAccentMat);
  chestBand.position.set(0, 1.13, -0.02);
  chestBand.rotation.x = 0.86;
  root.add(chestBand);

  // Separate Head/Helmet group (hidden ONLY in 1st-person cockpit camera)
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.33, -0.15);
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.068, 0.12, 10), gloveMat);
  neck.position.set(0, -0.09, 0.04);
  neck.rotation.x = 0.5;
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.148, 20, 16), helmetMat);
  helmet.scale.set(0.92, 0.96, 1.14);
  helmet.castShadow = true;
  const helmetFin = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.05, 0.16), jacketAccentMat);
  helmetFin.position.set(0, 0.08, 0.11);
  helmetFin.rotation.x = -0.35;
  const visor = new THREE.Mesh(new THREE.SphereGeometry(0.132, 16, 12, Math.PI * 0.18, Math.PI * 0.64, Math.PI * 0.30, Math.PI * 0.28), visorMat);
  visor.scale.set(0.98, 0.96, 1.18);
  visor.rotation.y = Math.PI * 0.5;
  visor.position.set(0, 0.01, -0.032);
  headGroup.add(neck, helmet, helmetFin, visor);
  root.add(headGroup);

  // Arms reaching forward to grip the real 3D clip-on handlebars + legs hugging tank
  [-1, 1].forEach((side) => {
    const shoulder = new THREE.Mesh(new THREE.SphereGeometry(0.084, 10, 10), jacketAccentMat);
    shoulder.position.set(side * 0.20, 1.22, -0.04);
    root.add(shoulder);

    const upperArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.052, 0.20, 5, 10), jacketMat);
    upperArm.position.set(side * 0.24, 1.12, -0.17);
    upperArm.rotation.x = 0.98;
    upperArm.rotation.z = side * -0.20;
    upperArm.castShadow = true;
    root.add(upperArm);

    const elbow = new THREE.Mesh(new THREE.SphereGeometry(0.048, 8, 8), carbonMat);
    elbow.position.set(side * 0.27, 1.04, -0.28);
    root.add(elbow);

    const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.042, 0.20, 5, 10), jacketMat);
    forearm.position.set(side * 0.29, 0.99, -0.43);
    forearm.rotation.x = 1.32;
    forearm.rotation.z = side * -0.08;
    root.add(forearm);

    // Gloved hand gripping the bar
    const hand = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 0.085), gloveMat);
    hand.position.set(side * 0.30, 0.96, -0.56);
    const knuckle = new THREE.Mesh(new THREE.BoxGeometry(0.072, 0.02, 0.036), jacketAccentMat);
    knuckle.position.set(side * 0.30, 0.99, -0.58);
    root.add(hand, knuckle);

    // Thigh hugging tank
    const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.074, 0.28, 5, 10), pantsMat);
    thigh.position.set(side * 0.21, 0.77, 0.14);
    thigh.rotation.x = 1.15;
    thigh.rotation.z = side * -0.16;
    thigh.castShadow = true;
    root.add(thigh);

    // Knee slider pad
    const knee = new THREE.Mesh(new THREE.SphereGeometry(0.056, 8, 8), jacketAccentMat);
    knee.position.set(side * 0.24, 0.67, -0.01);
    root.add(knee);

    // Lower leg / shin tucked back to rearset footpeg
    const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.054, 0.28, 5, 10), carbonMat);
    shin.position.set(side * 0.23, 0.50, 0.14);
    shin.rotation.x = -0.62;
    root.add(shin);

    // Racing boot on peg
    const boot = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.085, 0.24), bootMat);
    boot.position.set(side * 0.23, 0.36, 0.22);
    root.add(boot);
  });

  return { root, headGroup };
}

/**
 * Standing 3D Racer for the Showroom Lobby turntable:
 * - Stands confidently BESIDE the parked superbike in an arms-crossed pose
 * - Wears the player's equipped racing suit, accent trim, helmet & visor glow
 */
export function buildLobbyStandingRacer(
  jacketMat: THREE.MeshStandardMaterial,
  jacketAccentMat: THREE.MeshStandardMaterial,
  helmetMat: THREE.MeshPhysicalMaterial,
  visorMat: THREE.MeshPhysicalMaterial
): THREE.Group {
  const root = new THREE.Group();
  root.userData.isRiderRoot = true;
  const pantsMat = new THREE.MeshStandardMaterial({ color: 0x16191f, roughness: 0.78, metalness: 0.08 });
  const bootMat = new THREE.MeshStandardMaterial({ color: 0x101318, roughness: 0.58, metalness: 0.2 });
  const gloveMat = new THREE.MeshStandardMaterial({ color: 0x11141a, roughness: 0.68, metalness: 0.15 });
  const carbonMat = new THREE.MeshStandardMaterial({ color: 0x1f242c, roughness: 0.45, metalness: 0.35 });

  // Ground contact shadow under boots
  // Legs & boots (confident athletic stance, feet flush at y = 0)
  [-1, 1].forEach((side) => {
    const boot = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.095, 0.26), bootMat);
    boot.position.set(side * 0.14, 0.0475, 0.045);
    boot.rotation.y = side * 0.12;
    boot.castShadow = true;
    root.add(boot);

    const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.062, 0.30, 6, 10), pantsMat);
    shin.position.set(side * 0.135, 0.29, 0.0);
    shin.rotation.z = side * 0.04;
    shin.castShadow = true;
    root.add(shin);

    const kneePad = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.10, 0.06), jacketAccentMat);
    kneePad.position.set(side * 0.13, 0.46, 0.055);
    root.add(kneePad);

    const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.080, 0.30, 6, 10), pantsMat);
    thigh.position.set(side * 0.125, 0.67, 0.0);
    thigh.rotation.z = side * 0.04;
    thigh.castShadow = true;
    root.add(thigh);
  });

  // Hips / Waist belt
  const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.21), jacketMat);
  pelvis.position.set(0, 0.90, 0);
  pelvis.castShadow = true;
  root.add(pelvis);

  const belt = new THREE.Mesh(new THREE.BoxGeometry(0.335, 0.045, 0.22), jacketAccentMat);
  belt.position.set(0, 0.96, 0);
  root.add(belt);

  // Broad upright torso wearing leather racing jacket
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.175, 0.34, 6, 14), jacketMat);
  torso.scale.set(1.18, 1.0, 0.72);
  torso.position.set(0, 1.21, 0);
  torso.castShadow = true;
  root.add(torso);

  // Chest armor accent & shoulder stripes
  const chestPlate = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.18, 0.05), carbonMat);
  chestPlate.position.set(0, 1.27, 0.125);
  root.add(chestPlate);

  const chestStripe = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.055, 0.055), jacketAccentMat);
  chestStripe.position.set(0, 1.32, 0.128);
  root.add(chestStripe);

  // Shoulder pads
  [-1, 1].forEach((side) => {
    const sh = new THREE.Mesh(new THREE.SphereGeometry(0.088, 12, 10), jacketAccentMat);
    sh.position.set(side * 0.235, 1.37, 0.0);
    sh.castShadow = true;
    root.add(sh);
  });

  // ARMS-CROSSED POSE across the chest
  // Left upper arm down + slightly forward
  const upperArmL = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.21, 6, 10), jacketMat);
  upperArmL.position.set(-0.245, 1.22, 0.055);
  upperArmL.rotation.z = 0.20;
  upperArmL.rotation.x = -0.32;
  upperArmL.castShadow = true;
  root.add(upperArmL);

  // Right upper arm down + slightly forward
  const upperArmR = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.21, 6, 10), jacketMat);
  upperArmR.position.set(0.245, 1.22, 0.068);
  upperArmR.rotation.z = -0.20;
  upperArmR.rotation.x = -0.36;
  upperArmR.castShadow = true;
  root.add(upperArmR);

  // Left forearm folded horizontally across lower chest (tucked slightly behind right)
  const forearmL = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.26, 6, 10), jacketMat);
  forearmL.position.set(-0.04, 1.12, 0.158);
  forearmL.rotation.z = Math.PI / 2 - 0.12;
  forearmL.rotation.y = 0.10;
  forearmL.castShadow = true;
  root.add(forearmL);

  // Right forearm folded cleanly over left across upper chest
  const forearmR = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.27, 6, 10), jacketMat);
  forearmR.position.set(0.03, 1.16, 0.188);
  forearmR.rotation.z = -Math.PI / 2 + 0.14;
  forearmR.rotation.y = -0.10;
  forearmR.castShadow = true;
  root.add(forearmR);

  // Gloved hands tucked against opposite biceps
  const gloveL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.07, 0.08), gloveMat);
  gloveL.position.set(0.16, 1.145, 0.165);
  const gloveR = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.07, 0.08), gloveMat);
  gloveR.position.set(-0.17, 1.19, 0.172);
  const knuckleL = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.025, 0.04), jacketAccentMat);
  knuckleL.position.set(0.16, 1.16, 0.195);
  const knuckleR = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.025, 0.04), jacketAccentMat);
  knuckleR.position.set(-0.17, 1.205, 0.202);
  root.add(gloveL, gloveR, knuckleL, knuckleR);

  // Neck & Equipped Racing Helmet facing forward (+Z in local group)
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.056, 0.072, 0.11, 12), gloveMat);
  neck.position.set(0, 1.46, 0.0);
  root.add(neck);

  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.61, 0.01);
  headGroup.rotation.y = 0.08;
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.145, 22, 18), helmetMat);
  helmet.scale.set(0.93, 0.98, 1.12);
  helmet.castShadow = true;
  const visor = new THREE.Mesh(
    new THREE.SphereGeometry(0.130, 18, 12, Math.PI * 0.16, Math.PI * 0.68, Math.PI * 0.28, Math.PI * 0.30),
    visorMat
  );
  visor.scale.set(0.99, 0.98, 1.16);
  visor.rotation.y = -Math.PI * 0.5;
  visor.position.set(0, 0.01, 0.03);
  const helmetStripe = new THREE.Mesh(new THREE.BoxGeometry(0.048, 0.04, 0.26), jacketAccentMat);
  helmetStripe.position.set(0, 0.125, -0.02);
  headGroup.add(helmet, visor, helmetStripe);
  root.add(headGroup);

  return root;
}

/**
 * Loads /models/superbike.glb once via GLTFLoader, normalizes its scale with THREE.Box3
 * so length = TARGET_BIKE_LENGTH, bottom sits flush on y = 0, centered on x = 0,
 * and front points straight forward down the highway (-Z).
 */
export function loadSuperbikeTemplate(): Promise<THREE.Group> {
  const loader = new GLTFLoader();
  return new Promise((resolve, reject) => {
    loader.load(
      '/models/superbike.glb',
      (gltf: GLTF) => {
        const raw = gltf.scene;
        const wrapper = new THREE.Group();
        const orientGroup = new THREE.Group();

        // Verified from binary GLB node bounds: -X is front -> rotateY(-PI/2) puts front on -Z
        orientGroup.rotation.y = -Math.PI / 2;
        orientGroup.add(raw);
        orientGroup.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(orientGroup);
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);

        const maxLen = Math.max(size.z, 0.001);
        const scale = TARGET_BIKE_LENGTH / maxLen;
        orientGroup.scale.setScalar(scale);
        orientGroup.updateMatrixWorld(true);

        // Recompute scaled bounds to place wheels flush on y = 0 and bike centered on x = 0, z = 0
        const scaledBox = new THREE.Box3().setFromObject(orientGroup);
        const scaledCenter = new THREE.Vector3();
        scaledBox.getCenter(scaledCenter);
        orientGroup.position.set(
          -scaledCenter.x,
          -scaledBox.min.y,
          -scaledCenter.z
        );

        wrapper.add(orientGroup);
        wrapper.updateMatrixWorld(true);
        resolve(wrapper);
      },
      undefined,
      (err) => reject(err)
    );
  });
}

/**
 * Clones the loaded GLB template for player or AI bot and upgrades every flat grey material
 * into crisp PBR materials: matte jet-black tires (#111111), dark gunmetal chassis (#1c1f24),
 * glossy clearcoated fairing paint (#00c853 or skin/bot color), smoked transparent windscreen,
 * brushed titanium exhaust, gold anodized forks, machined brake rotors, and spinning wheel nodes.
 */
/**
 * Clones the loaded Kawasaki Ninja H2 superbike.glb preserving 100% of its authentic
 * original PBR materials, colors, black fairings, green trellis frame, and matte tires.
 * - Ensures SRGBColorSpace on any embedded diffuse/emissive textures
 * - Sets balanced envMapIntensity (~0.78) so glossy black & green pop without washing out
 * - Makes ONLY the windscreen mesh (Mesh_0016.rip) subtly clear transparent for 1st-person view
 * - Tracks tintable main fairing materials so non-default Store skins & AI bots can apply
 *   a subtle color tint without touching tires, engine, green frame, or glass.
 */
function instantiateGlbIntoBike(
  template: THREE.Group,
  bike: BuiltBike
): {
  frontSpin: THREE.Object3D[];
  rearSpin: THREE.Object3D[];
  fairingMats: Array<{ mat: THREE.MeshStandardMaterial; origColor: THREE.Color; origMetalness: number; origRoughness: number }>;
} {
  const clone = template.clone(true);
  clone.updateMatrixWorld(true);

  const frontSpin: THREE.Object3D[] = [];
  const rearSpin: THREE.Object3D[] = [];
  const fairingMats: Array<{ mat: THREE.MeshStandardMaterial; origColor: THREE.Color; origMetalness: number; origRoughness: number }> = [];
  const glassCandidates: GlassCandidateEntry[] = [];
  const clonedMatCache = new Map<THREE.Material, THREE.Material>();

  // Brand-new realistic dark-tinted clear motorcycle glass for ONLY the windscreen mesh
  const windscreenMat = new THREE.MeshPhysicalMaterial({
    color: '#0c1218',
    transparent: true,
    opacity: 0.24,
    roughness: 0.06,
    metalness: 0.1,
    clearcoat: 1.0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const cloneOriginalMaterial = (src: THREE.Material): THREE.Material => {
    const existing = clonedMatCache.get(src);
    if (existing) return existing;
    const mat = src.clone();
    const std = mat as THREE.MeshStandardMaterial;
    if (std.isMeshStandardMaterial || (std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
      if (std.map) {
        std.map.colorSpace = THREE.SRGBColorSpace;
        std.map.needsUpdate = true;
      }
      if (std.emissiveMap) {
        std.emissiveMap.colorSpace = THREE.SRGBColorSpace;
        std.emissiveMap.needsUpdate = true;
      }
      std.envMapIntensity = 0.78;
      std.needsUpdate = true;
    }
    clonedMatCache.set(src, mat);
    return mat;
  };

  clone.traverse((obj) => {
    const objName = obj.name || '';
    const parentName = obj.parent?.name || '';

    if (hasAnyPrefix(objName, FRONT_WHEEL_PREFIXES)) frontSpin.push(obj);
    if (hasAnyPrefix(objName, REAR_WHEEL_PREFIXES)) rearSpin.push(obj);

    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    mesh.castShadow = true;
    mesh.receiveShadow = true;

    // Hide tiny stray origin helper quads
    if (hasAnyPrefix(objName, HIDDEN_HELPER_PREFIXES) || hasAnyPrefix(parentName, HIDDEN_HELPER_PREFIXES)) {
      mesh.visible = false;
      return;
    }

    // Clone original GLB PBR material(s) per bike instance so tinting never mutates the shared template
    const origMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!origMat) return;
    const matName = origMat.name || '';

    // Windscreen ONLY: replace with brand-new dark-tinted clear motorcycle glass MeshPhysicalMaterial
    if (objName.startsWith(WINDSCREEN_PREFIX) || parentName.startsWith(WINDSCREEN_PREFIX)) {
      const savedOrigMat = cloneOriginalMaterial(origMat);
      mesh.material = windscreenMat;
      mesh.castShadow = false;
      mesh.renderOrder = 3;
      glassCandidates.push({
        id: objName || WINDSCREEN_PREFIX,
        label: 'Upper Windscreen (Mesh_0016)',
        mesh,
        origMat: savedOrigMat,
        active: true,
      });
      return;
    }

    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map(cloneOriginalMaterial);
    } else {
      mesh.material = cloneOriginalMaterial(origMat);
    }

    // Track optional neighbor front/white meshes for lightweight F8 Glass Tuner (100% untouched by default!)
    const isNeighborGlassCandidate =
      objName.startsWith('Mesh_0039.rip__0') ||
      (objName.startsWith('Mesh_0166.rip') && matName === 'Vt_Liu.015') ||
      (objName.startsWith('Mesh_0123.rip') && matName === 'Vt_Liu.015');
    if (isNeighborGlassCandidate) {
      const entryLabel = objName.startsWith('Mesh_0039.rip__0')
        ? 'Nose Center Lens (Mesh_0039)'
        : objName.startsWith('Mesh_0166.rip')
          ? 'Front Visor Strip (Mesh_0166.015)'
          : 'Upper Trim (Mesh_0123.015)';
      glassCandidates.push({
        id: objName,
        label: entryLabel,
        mesh,
        origMat: mesh.material as THREE.Material,
        active: false,
      });
    }

    // Register main fairing/body meshes for optional subtle Store/AI tinting
    const activeMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
    if (
      activeMat &&
      activeMat.isMeshStandardMaterial &&
      TINTABLE_FAIRING_MATERIALS.has(matName) &&
      !fairingMats.some((entry) => entry.mat === activeMat)
    ) {
      fairingMats.push({
        mat: activeMat,
        origColor: activeMat.color.clone(),
        origMetalness: activeMat.metalness,
        origRoughness: activeMat.roughness,
      });
    }
  });

  // Swap out procedural fallback visuals, keep lights/flames/rider/shadow intact
  while (bike.modelContainer.children.length > 0) {
    bike.modelContainer.remove(bike.modelContainer.children[0]);
  }
  bike.modelContainer.add(clone);
  bike.usingGlb = true;
  bike.windscreenMat = windscreenMat;
  bike.glassCandidates = glassCandidates;
  bike.glbFairingMats = fairingMats;
  if (bike.glbInitialTintColor !== null) {
    bike.setFairingTint(bike.glbInitialTintColor);
  }
  return { frontSpin, rearSpin, fairingMats };
}

/**
 * Builds the bike shell (shadow, leanGroup, materials, lights, exhaust flames, seated rider,
 * and procedural fallback bike). Calling `applyGlbModel(template)` upgrades it cleanly to the
 * real /models/superbike.glb with ZERO flickering or missing references!
 */
export function buildSportsBike(opts: BuildBikeOptions): BuiltBike {
  const root = new THREE.Group();

  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.5, 3.0),
    new THREE.MeshBasicMaterial({ map: opts.shadowTexture, transparent: true, opacity: 0.62, depthWrite: false })
  );
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.position.y = 0.015;
  root.add(contactShadow);

  const leanGroup = new THREE.Group();
  root.add(leanGroup);

  if (opts.labelText) {
    root.add(createNameplateSprite(opts.labelText, opts.labelColor || '#22d3ee'));
  }

  // Model container (initially holds procedural fallback; swapped immediately when superbike.glb loads)
  const modelContainer = new THREE.Group();
  leanGroup.add(modelContainer);

  // Core shared PBR materials (used by procedural fallback; original GLB stays untouched unless tinted!)
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x0d0e10, roughness: 0.9, metalness: 0.0 });
  const rimMat = new THREE.MeshStandardMaterial({ color: opts.rimColor || 0x1a1d22, roughness: 0.28, metalness: 0.65 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x1e2229, roughness: 0.42, metalness: 0.45 });
  const chromeMat = new THREE.MeshStandardMaterial({ color: 0xdbe2eb, roughness: 0.16, metalness: 0.94 });
  const bodyFairingMat = new THREE.MeshStandardMaterial({
    color: opts.bodyColor ?? 0x14181f,
    roughness: 0.24,
    metalness: 0.25,
    envMapIntensity: 0.78,
  });
  const fairingMat = new THREE.MeshStandardMaterial({
    color: opts.fairingColor,
    roughness: 0.24,
    metalness: 0.25,
    envMapIntensity: 0.78,
  });
  const neonMat = new THREE.MeshStandardMaterial({
    color: opts.neonColor ?? 0x00e639,
    emissive: opts.neonColor ?? 0x00e639,
    emissiveIntensity: 1.15,
    roughness: 0.2,
  });
  const carbonMat = new THREE.MeshStandardMaterial({ color: 0x181b22, roughness: 0.45, metalness: 0.28 });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x0a1628,
    roughness: 0.05,
    metalness: 0.1,
    transparent: true,
    opacity: 0.16,
    clearcoat: 1.0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const forkGoldMat = new THREE.MeshStandardMaterial({ color: 0xd4a438, roughness: 0.22, metalness: 0.9 });
  const headlightMat = new THREE.MeshBasicMaterial({ color: 0xfff8e2 });
  const tailLightMat = new THREE.MeshStandardMaterial({
    color: 0xcc1111,
    emissive: 0xff1a1a,
    emissiveIntensity: 1.4,
    roughness: 0.2,
  });

  // Procedural fallback wheels/body (used ONLY if /models/superbike.glb fails to load)
  const frontAssembly = new THREE.Group();
  frontAssembly.position.set(0, 0, -0.58);
  leanGroup.add(frontAssembly);

  function makeWheel(width: number): THREE.Group {
    const wGroup = new THREE.Group();
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.28, width, 14, 28), tireMat);
    tire.rotation.y = Math.PI / 2;
    tire.castShadow = true;
    wGroup.add(tire);
    const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.21, width * 1.1, 18), rimMat);
    rim.rotation.z = Math.PI / 2;
    wGroup.add(rim);
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.02, 20), chromeMat);
    disc.rotation.z = Math.PI / 2;
    disc.position.x = width * 0.62;
    wGroup.add(disc);
    return wGroup;
  }

  const rearWheelFallback = makeWheel(0.11);
  rearWheelFallback.position.set(0, 0.34, 0.78);
  const frontWheelFallback = makeWheel(0.085);
  frontWheelFallback.position.set(0, 0.34, -0.78);

  const fallbackGroup = new THREE.Group();
  const swingarm = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.09, 0.68), frameMat);
  swingarm.position.set(0, 0.36, 0.46);
  const engine = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.38, 0.56), frameMat);
  engine.position.set(0, 0.46, 0.02);
  engine.castShadow = true;
  const sideFairing = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.34, 0.92), fairingMat);
  sideFairing.position.set(0, 0.66, -0.18);
  sideFairing.castShadow = true;
  const fuelTank = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.26, 0.58), fairingMat);
  fuelTank.position.set(0, 0.86, -0.08);
  fuelTank.rotation.x = 0.14;
  const tailCowl = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.16, 0.52), fairingMat);
  tailCowl.position.set(0, 0.88, 0.68);
  tailCowl.rotation.x = -0.22;
  const noseCone = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.24, 0.42), fairingMat);
  noseCone.position.set(0, 0.88, -0.66);
  noseCone.rotation.x = 0.26;
  const windscreen = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.26, 0.04), glassMat);
  windscreen.position.set(0, 1.04, -0.63);
  windscreen.rotation.x = -0.78;
  const handlebar = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.68, 10), frameMat);
  handlebar.rotation.z = Math.PI / 2;
  handlebar.position.set(0, 0.99, -0.50);
  [-0.12, 0.12].forEach((fx) => {
    const fork = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.032, 0.72, 10), forkGoldMat);
    fork.position.set(fx, 0.62, -0.65);
    fork.rotation.x = -0.34;
    fallbackGroup.add(fork);
  });
  [-0.1, 0.1].forEach((hx) => {
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.06, 0.05), headlightMat);
    lamp.position.set(hx, 0.86, -0.87);
    fallbackGroup.add(lamp);
  });
  const tailStrip = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.06, 0.06), tailLightMat);
  tailStrip.position.set(0, 0.92, 0.94);
  fallbackGroup.add(rearWheelFallback, frontWheelFallback, swingarm, engine, sideFairing, fuelTank, tailCowl, noseCone, windscreen, handlebar, tailStrip);
  modelContainer.add(fallbackGroup);

  // Twin Nitro Exhaust Flame Jets (additive cyan plumes at exhaust tips)
  const nitroFlames: THREE.Mesh[] = [];
  [-0.22, 0.22].forEach((ex) => {
    const flameOuter = new THREE.Mesh(
      new THREE.ConeGeometry(0.085, 0.90, 12),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    flameOuter.rotation.x = Math.PI / 2;
    flameOuter.position.set(ex, 0.44, 1.42);
    flameOuter.visible = false;
    leanGroup.add(flameOuter);
    const flameHalo = opts.makeGlowSprite(opts.glowCyanTex, 0x38bdf8, 0.85);
    flameHalo.scale.set(0.95, 0.95, 1);
    flameHalo.position.set(0, 0.35, 0);
    flameOuter.add(flameHalo);
    nitroFlames.push(flameOuter);
  });

  // Real Tail Light glow + additive brake halo (NO fake headlight cones!)
  let tailLightGlow: THREE.PointLight | null = null;
  if (opts.hasLights) {
    tailLightGlow = new THREE.PointLight(0xff1e1e, 2.2, 6.5, 1.2);
    tailLightGlow.position.set(0, 0.88, 1.18);
    leanGroup.add(tailLightGlow);
  }
  const tailHalo = opts.makeGlowSprite(opts.glowRedTex, 0xff2a2a, 0.55);
  tailHalo.scale.set(1.15, 0.65, 1);
  tailHalo.position.set(0, 0.86, 1.08);
  leanGroup.add(tailHalo);

  // Real THREE.SpotLight Headlights (ZERO fake translucent ConeGeometry!)
  let headlightSpot: THREE.SpotLight | null = null;
  const headlightSpots: THREE.SpotLight[] = [];
  if (opts.hasLights) {
    const mainSpot = new THREE.SpotLight(0xfff1d2, 26, 110, Math.PI / 5.2, 0.58, 1.05);
    mainSpot.position.set(0, 0.84, -0.48);
    mainSpot.target.position.set(0, 0.0, -38);
    frontAssembly.add(mainSpot, mainSpot.target);
    headlightSpot = mainSpot;
    headlightSpots.push(mainSpot);

    const wideFillSpot = new THREE.SpotLight(0xffe9c2, 12, 55, Math.PI / 3.4, 0.72, 1.15);
    wideFillSpot.position.set(0, 0.82, -0.46);
    wideFillSpot.target.position.set(0, 0.0, -14);
    frontAssembly.add(wideFillSpot, wideFillSpot.target);
    headlightSpots.push(wideFillSpot);

    const headHalo = opts.makeGlowSprite(opts.glowWhiteTex, 0xfff3d4, 0.42);
    headHalo.scale.set(0.65, 0.42, 1);
    headHalo.position.set(0, 0.82, -0.56);
    frontAssembly.add(headHalo);
  }

  // Seated 3D Racer (gripping handlebars, leaning with bike; headGroup hides ONLY in 1st-person)
  const jacketMat = new THREE.MeshStandardMaterial({ color: 0x1d222e, roughness: 0.72, metalness: 0.12 });
  const jacketAccentMat = new THREE.MeshStandardMaterial({ color: opts.accentColor, roughness: 0.52, metalness: 0.18 });
  const helmetMat = new THREE.MeshPhysicalMaterial({
    color: opts.helmetColor,
    roughness: 0.14,
    metalness: 0.25,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
  });
  const visorMat = new THREE.MeshPhysicalMaterial({
    color: 0x0b1524,
    emissive: 0x000000,
    emissiveIntensity: 0.0,
    roughness: 0.05,
    metalness: 0.1,
    clearcoat: 1.0,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const seatedRider = buildSeatedRacer(jacketMat, jacketAccentMat, helmetMat, visorMat, carbonMat);
  seatedRider.root.userData.isRiderRoot = true;
  leanGroup.add(seatedRider.root);

  const built: BuiltBike = {
    root,
    leanGroup,
    frontAssembly,
    modelContainer,
    riderGroup: seatedRider.root,
    riderHeadGroup: seatedRider.headGroup,
    glbRacer: null,
    rearWheelSpinNodes: [],
    frontWheelSpinNodes: [],
    rearWheelFallback,
    frontWheelFallback,
    bodyFairingMat,
    fairingMat,
    rimMat,
    neonMat,
    jacketMat,
    jacketAccentMat,
    helmetMat,
    visorMat,
    tailLightMat,
    tailLightGlow,
    tailHalo,
    headlightSpot,
    headlightSpots,
    nitroFlames,
    windscreenMat: null,
    glassCandidates: [],
    glbFairingMats: [],
    glbInitialTintColor: opts.preserveOriginalGlb ? null : opts.fairingColor,
    setFairingTint(hexColor: number | null) {
      built.glbInitialTintColor = hexColor;
      const tintColor = hexColor !== null ? new THREE.Color(hexColor) : null;
      built.glbFairingMats.forEach((entry) => {
        if (tintColor === null) {
          // Restore 100% original Kawasaki Ninja H2 GLB PBR color/finish
          entry.mat.color.copy(entry.origColor);
          entry.mat.metalness = entry.origMetalness;
          entry.mat.roughness = entry.origRoughness;
        } else {
          // Apply subtle rich color tint over main fairings while keeping dark metallic depth
          entry.mat.color.copy(entry.origColor).lerp(tintColor, 0.62);
          entry.mat.metalness = Math.max(entry.origMetalness, 0.35);
          entry.mat.roughness = 0.26;
        }
        entry.mat.envMapIntensity = 0.78;
        entry.mat.needsUpdate = true;
      });
    },
    usingGlb: false,
    // Slightly higher & forward behind the clear tinted windscreen so highway & oncoming cars are 100% visible!
    cockpitAnchorLocal: new THREE.Vector3(0, 1.30, -0.32),
    cockpitLookLocal: new THREE.Vector3(0, 1.06, -32),
    applyGlbModel(template: THREE.Group) {
      try {
        const { frontSpin, rearSpin } = instantiateGlbIntoBike(template, built);
        built.frontWheelSpinNodes = frontSpin;
        built.rearWheelSpinNodes = rearSpin;
      } catch (err) {
        console.warn('Failed to apply superbike.glb; keeping procedural fallback:', err);
      }
    },
    applyGlbRacer(template: THREE.Group, outfit: RacerOutfitColors) {
      try {
        const glbRig = instantiateRacerFromTemplate(template, {
          mode: 'seated',
          outfit,
        });
        // Purge & dispose EVERY existing rider root on leanGroup so duplicate riders are impossible
        for (let i = leanGroup.children.length - 1; i >= 0; i--) {
          const ch = leanGroup.children[i];
          if (ch.userData && ch.userData.isRiderRoot) {
            leanGroup.remove(ch);
            disposeObject3D(ch);
          }
        }
        built.riderGroup = glbRig.root;
        built.riderHeadGroup = glbRig.root;
        built.glbRacer = glbRig;
        glbRig.root.visible = opts.labelText ? true : false;
        leanGroup.add(glbRig.root);
      } catch (err) {
        console.warn('Failed to apply racer.glb; keeping procedural fallback:', err);
      }
    },
  };

  return built;
}
