import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

export interface TrafficVisualParts {
  group: THREE.Group;
  wheels: THREE.Object3D[];
  halfWidth: number;
  halfLength: number;
  type: 'sedan' | 'suv' | 'truck';
  indMatL: THREE.MeshBasicMaterial;
  indMatR: THREE.MeshBasicMaterial;
  indHaloL: THREE.Sprite;
  indHaloR: THREE.Sprite;
  tailHalos: THREE.Sprite[];
  headHalos: THREE.Sprite[];
}

export interface TrafficSharedAssets {
  tireMat: THREE.MeshStandardMaterial;
  rimMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshPhysicalMaterial;
  tailMat: THREE.MeshBasicMaterial;
  headMat: THREE.MeshBasicMaterial;
  bumperMat: THREE.MeshStandardMaterial;
  shadowTexture: THREE.Texture;
  glowAmberTex: THREE.Texture;
  glowRedTex: THREE.Texture;
  glowWhiteTex: THREE.Texture;
  makeGlowSprite: (tex: THREE.Texture, colorHex: number, baseOpacity: number) => THREE.Sprite;
}

const chromeMat = new THREE.MeshStandardMaterial({ color: 0xd1d8e0, roughness: 0.22, metalness: 0.85 });
const grilleMat = new THREE.MeshStandardMaterial({ color: 0x101318, roughness: 0.65, metalness: 0.35 });
const interiorMat = new THREE.MeshStandardMaterial({ color: 0x161920, roughness: 0.88, metalness: 0.05 });
const plateMat = new THREE.MeshBasicMaterial({ color: 0xe8edf2 });
const cargoMat = new THREE.MeshStandardMaterial({ color: 0xdde3ea, roughness: 0.48, metalness: 0.2 });
const ribMat = new THREE.MeshStandardMaterial({ color: 0xb8c2cf, roughness: 0.45, metalness: 0.3 });
const markerAmberMat = new THREE.MeshBasicMaterial({ color: 0xffa600 });
const reflectorStripeMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
const hazardRedMat = new THREE.MeshBasicMaterial({ color: 0xdc2626 });

function addAlloyWheel(
  parent: THREE.Group,
  wheels: THREE.Object3D[],
  tireMat: THREE.MeshStandardMaterial,
  rimMat: THREE.MeshStandardMaterial,
  x: number,
  y: number,
  z: number,
  r: number,
  width = 0.26
): void {
  const wg = new THREE.Group();
  wg.position.set(x, y, z);

  // Dark matte rubber tire with chamfered sidewall ring
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(r, r, width, 20), tireMat);
  tire.rotation.z = Math.PI / 2;
  tire.castShadow = true;
  wg.add(tire);

  // Subtle recessed dark inner wheel drum + brake caliper accent
  const caliper = new THREE.Mesh(new THREE.BoxGeometry(width * 0.45, r * 0.28, r * 0.18), hazardRedMat);
  caliper.position.set(x > 0 ? width * 0.14 : -width * 0.14, r * 0.14, -r * 0.26);
  wg.add(caliper);

  // Recessed metallic alloy rim barrel
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.62, r * 0.62, width + 0.02, 16), rimMat);
  rim.rotation.z = Math.PI / 2;
  wg.add(rim);

  // 5-spoke star alloy center
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.22, r * 0.22, width + 0.05, 10), rimMat);
  hub.rotation.z = Math.PI / 2;
  wg.add(hub);
  for (let s = 0; s < 5; s++) {
    const spoke = new THREE.Mesh(new THREE.BoxGeometry(width + 0.04, r * 0.56, r * 0.10), rimMat);
    spoke.rotation.x = (s * Math.PI * 2) / 5;
    wg.add(spoke);
  }

  parent.add(wg);
  wheels.push(wg);
}

/**
 * Builds sculpted, realistic multi-part 3D highway vehicles (Sedan/Sports, SUV, Cargo Truck/Lorry)
 * replacing flat rectangular boxes completely.
 */
export function createMultiPartTrafficVehicle(
  type: 'sedan' | 'suv' | 'truck',
  colorHex: number,
  assets: TrafficSharedAssets
): TrafficVisualParts {
  const group = new THREE.Group();
  const wheels: THREE.Object3D[] = [];
  const bodyMat = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    roughness: 0.22,
    metalness: 0.35,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    envMapIntensity: 0.72,
  });

  let halfWidth = 0.94;
  let halfLength = 2.28;

  if (type === 'sedan') {
    halfWidth = 0.94;
    halfLength = 2.28;

    // Sculpted extruded sedan side profile (smooth aerodynamic fastback!)
    const shape = new THREE.Shape();
    shape.moveTo(-2.24, 0.29);
    shape.lineTo(-2.26, 0.54); // Lower front splitter lip
    shape.lineTo(-2.14, 0.72); // Front nose curve
    shape.lineTo(-1.82, 0.82); // Front fender crest
    shape.lineTo(-0.88, 0.94); // Sloped aerodynamic hood
    shape.lineTo(-0.24, 1.38); // Angled front windshield
    shape.lineTo(0.32, 1.41);  // Crowned roof peak
    shape.lineTo(0.88, 1.37);  // Swept roofline
    shape.lineTo(1.56, 0.97);  // Angled fastback rear glass
    shape.lineTo(2.14, 0.92);  // Rear trunk deck
    shape.lineTo(2.26, 0.68);  // Rear bumper curve
    shape.lineTo(2.20, 0.29);  // Rear diffuser
    shape.closePath();

    const bodyGeo = new THREE.ExtrudeGeometry(shape, {
      depth: 1.78,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.05,
      bevelSegments: 3,
    });
    bodyGeo.translate(0, 0, -0.89);
    // Extrude is in XY with depth along Z -> rotate +Y 90° so nose faces -Z
    bodyGeo.rotateY(-Math.PI / 2);
    const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    group.add(bodyMesh);

    // Raised aerodynamic rear wing spoiler on twin struts
    const spoilerBlade = new THREE.Mesh(new THREE.BoxGeometry(1.64, 0.05, 0.26), assets.bumperMat);
    spoilerBlade.position.set(0, 1.09, 2.09);
    spoilerBlade.rotation.x = 0.14;
    group.add(spoilerBlade);
    [-0.56, 0.56].forEach((sx) => {
      const strut = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.15, 0.16), assets.bumperMat);
      strut.position.set(sx, 1.00, 2.08);
      group.add(strut);
    });

    // Sculpted lower wheel arch flares, side skirts & door handles
    [-0.93, 0.93].forEach((sx) => {
      const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.15, 2.18), assets.bumperMat);
      skirt.position.set(sx, 0.32, 0.0);
      group.add(skirt);
      const bPillar = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.38, 0.10), assets.bumperMat);
      bPillar.position.set(sx * 0.97, 1.17, 0.26);
      group.add(bPillar);
      [-0.12, 0.68].forEach((hz) => {
        const handle = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.04, 0.18), chromeMat);
        handle.position.set(sx * 0.99, 0.84, hz);
        group.add(handle);
      });
      [-1.34, 1.36].forEach((az) => {
        const arch = new THREE.Mesh(new THREE.TorusGeometry(0.39, 0.055, 8, 16, Math.PI), assets.bumperMat);
        arch.rotation.y = Math.PI / 2;
        arch.position.set(sx * 0.98, 0.36, az);
        group.add(arch);
      });
    });

    // Dark interior cabin core (visible through realistic clear tinted windshields)
    const cabinCore = new THREE.Mesh(new THREE.BoxGeometry(1.48, 0.36, 1.68), interiorMat);
    cabinCore.position.set(0, 1.12, 0.28);
    group.add(cabinCore);

    // Angled clear tinted front & rear windshields + side window panes
    const frontGlass = new THREE.Mesh(new THREE.PlaneGeometry(1.54, 0.72), assets.glassMat);
    frontGlass.position.set(0, 1.16, -0.60);
    frontGlass.rotation.x = -0.92;
    const rearGlass = new THREE.Mesh(new THREE.PlaneGeometry(1.48, 0.74), assets.glassMat);
    rearGlass.position.set(0, 1.18, 1.22);
    rearGlass.rotation.x = 1.02;
    group.add(frontGlass, rearGlass);
    [-0.905, 0.905].forEach((wx) => {
      const sideWin = new THREE.Mesh(new THREE.PlaneGeometry(1.62, 0.38), assets.glassMat);
      sideWin.position.set(wx, 1.17, 0.30);
      sideWin.rotation.y = wx > 0 ? Math.PI / 2 : -Math.PI / 2;
      group.add(sideWin);
    });

    // Front radiator grille with chrome surround, fog intakes, bumper & dual exhaust tips
    const grille = new THREE.Mesh(new THREE.BoxGeometry(1.06, 0.23, 0.08), grilleMat);
    grille.position.set(0, 0.54, -2.29);
    const grilleTrim = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.04, 0.09), chromeMat);
    grilleTrim.position.set(0, 0.65, -2.29);
    const frontBumper = new THREE.Mesh(new THREE.BoxGeometry(1.90, 0.16, 0.18), assets.bumperMat);
    frontBumper.position.set(0, 0.35, -2.26);
    const rearBumper = new THREE.Mesh(new THREE.BoxGeometry(1.92, 0.18, 0.18), assets.bumperMat);
    rearBumper.position.set(0, 0.35, 2.26);
    const rearPlate = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.14, 0.04), plateMat);
    rearPlate.position.set(0, 0.62, 2.28);
    group.add(grille, grilleTrim, frontBumper, rearBumper, rearPlate);

    // Wide modern LED tail light bar + twin swept front LED headlights + dual chrome exhausts
    const tailBar = new THREE.Mesh(new THREE.BoxGeometry(1.60, 0.07, 0.05), assets.tailMat);
    tailBar.position.set(0, 0.80, 2.27);
    group.add(tailBar);
    [-0.64, 0.64].forEach((lx) => {
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.40, 0.10, 0.06), assets.headMat);
      head.position.set(lx, 0.72, -2.27);
      const intake = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.12, 0.06), grilleMat);
      intake.position.set(lx * 1.1, 0.44, -2.27);
      const tailPod = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.14, 0.06), assets.tailMat);
      tailPod.position.set(lx, 0.80, 2.28);
      const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.16, 10), chromeMat);
      exhaust.rotation.x = Math.PI / 2;
      exhaust.position.set(lx * 0.86, 0.33, 2.31);
      group.add(head, intake, tailPod, exhaust);
    });

    // Side-view mirrors
    [-1.02, 1.02].forEach((mx) => {
      const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.10, 0.14), bodyMat);
      mirror.position.set(mx, 0.99, -0.52);
      group.add(mirror);
    });

    // 4 recessed dark rubber tires with 5-spoke alloy rims
    [[-0.86, -1.34], [0.86, -1.34], [-0.86, 1.36], [0.86, 1.36]].forEach(([wx, wz]) =>
      addAlloyWheel(group, wheels, assets.tireMat, assets.rimMat, wx, 0.36, wz, 0.36)
    );
  } else if (type === 'suv') {
    halfWidth = 1.00;
    halfLength = 2.40;

    // Sculpted extruded SUV crossover silhouette
    const shape = new THREE.Shape();
    shape.moveTo(-2.34, 0.36);
    shape.lineTo(-2.34, 0.76);
    shape.lineTo(-2.06, 0.96);
    shape.lineTo(-0.92, 1.08);
    shape.lineTo(-0.34, 1.72);
    shape.lineTo(1.76, 1.72);
    shape.lineTo(2.26, 1.12);
    shape.lineTo(2.36, 0.82);
    shape.lineTo(2.32, 0.36);
    shape.closePath();

    const bodyGeo = new THREE.ExtrudeGeometry(shape, {
      depth: 1.90,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.06,
      bevelSegments: 2,
    });
    bodyGeo.translate(0, 0, -0.95);
    bodyGeo.rotateY(-Math.PI / 2);
    const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    group.add(bodyMesh);

    // Roof rails, shark-fin antenna & dark protective wheel arches
    [-0.74, 0.74].forEach((rx) => {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.07, 1.85), chromeMat);
      rail.position.set(rx, 1.80, 0.70);
      group.add(rail);
    });
    const sharkFin = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.16, 4), bodyMat);
    sharkFin.position.set(0, 1.82, 1.48);
    sharkFin.rotation.x = -0.35;
    group.add(sharkFin);
    [-0.99, 0.99].forEach((sx) => {
      const cladding = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.20, 2.3), assets.bumperMat);
      cladding.position.set(sx, 0.42, 0.02);
      const beltTrim = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.035, 2.02), chromeMat);
      beltTrim.position.set(sx * 0.98, 1.16, 0.68);
      group.add(cladding, beltTrim);
      [-1.42, 1.44].forEach((az) => {
        const arch = new THREE.Mesh(new THREE.TorusGeometry(0.45, 0.065, 8, 16, Math.PI), assets.bumperMat);
        arch.rotation.y = Math.PI / 2;
        arch.position.set(sx * 0.98, 0.42, az);
        group.add(arch);
      });
    });

    // Dark interior + angled clear tinted front/rear/side glass
    const interior = new THREE.Mesh(new THREE.BoxGeometry(1.62, 0.48, 2.15), interiorMat);
    interior.position.set(0, 1.38, 0.62);
    group.add(interior);
    const fGlass = new THREE.Mesh(new THREE.PlaneGeometry(1.66, 0.80), assets.glassMat);
    fGlass.position.set(0, 1.42, -0.65);
    fGlass.rotation.x = -0.82;
    const rGlass = new THREE.Mesh(new THREE.PlaneGeometry(1.62, 0.72), assets.glassMat);
    rGlass.position.set(0, 1.42, 2.02);
    rGlass.rotation.x = 0.72;
    group.add(fGlass, rGlass);
    [-0.96, 0.96].forEach((wx) => {
      const sWin = new THREE.Mesh(new THREE.PlaneGeometry(2.02, 0.48), assets.glassMat);
      sWin.position.set(wx, 1.42, 0.68);
      sWin.rotation.y = wx > 0 ? Math.PI / 2 : -Math.PI / 2;
      group.add(sWin);
    });

    // Grille, bumpers, plate, LED headlights & vertical taillights
    const grille = new THREE.Mesh(new THREE.BoxGeometry(1.22, 0.34, 0.08), grilleMat);
    grille.position.set(0, 0.70, -2.39);
    const fBumper = new THREE.Mesh(new THREE.BoxGeometry(2.02, 0.22, 0.20), assets.bumperMat);
    fBumper.position.set(0, 0.42, -2.36);
    const rBumper = new THREE.Mesh(new THREE.BoxGeometry(2.02, 0.24, 0.22), assets.bumperMat);
    rBumper.position.set(0, 0.42, 2.38);
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.15, 0.04), plateMat);
    plate.position.set(0, 0.76, 2.40);
    group.add(grille, fBumper, rBumper, plate);

    [-0.74, 0.74].forEach((lx) => {
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.16, 0.06), assets.headMat);
      head.position.set(lx, 0.86, -2.38);
      const tail = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.36, 0.06), assets.tailMat);
      tail.position.set(lx, 0.98, 2.38);
      group.add(head, tail);
    });
    [-1.09, 1.09].forEach((mx) => {
      const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.13, 0.16), bodyMat);
      mirror.position.set(mx, 1.18, -0.56);
      group.add(mirror);
    });

    [[-0.92, -1.42], [0.92, -1.42], [-0.92, 1.44], [0.92, 1.44]].forEach(([wx, wz]) =>
      addAlloyWheel(group, wheels, assets.tireMat, assets.rimMat, wx, 0.42, wz, 0.42, 0.29)
    );
  } else {
    // Detailed Multi-Part Cargo Truck / Lorry (separated aero cab + ribbed corrugated trailer!)
    halfWidth = 1.22;
    halfLength = 3.92;

    // Steel ladder chassis frame running full length
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.96, 0.38, 7.6), assets.bumperMat);
    chassis.position.set(0, 0.68, 0.05);
    group.add(chassis);

    // Aerodynamic front truck cab (sloped front windshield + distinct roof aero fairing)
    const cabBase = new THREE.Mesh(new THREE.BoxGeometry(2.26, 1.92, 1.98), bodyMat);
    cabBase.position.set(0, 1.62, -2.74);
    cabBase.castShadow = true;
    const cabFairing = new THREE.Mesh(new THREE.BoxGeometry(2.14, 0.56, 1.25), bodyMat);
    cabFairing.position.set(0, 2.82, -2.42);
    cabFairing.rotation.x = 0.28;
    group.add(cabBase, cabFairing);

    // Clear tinted sloped windshield + dark cab interior
    const cabInt = new THREE.Mesh(new THREE.BoxGeometry(1.98, 0.70, 0.4), interiorMat);
    cabInt.position.set(0, 2.08, -3.50);
    const cabGlass = new THREE.Mesh(new THREE.PlaneGeometry(2.04, 0.80), assets.glassMat);
    cabGlass.position.set(0, 2.08, -3.76);
    cabGlass.rotation.x = -0.14;
    group.add(cabInt, cabGlass);

    // Heavy front bumper, chrome horizontal-slatted grille, LED headlights, sun visor & amber marker lights
    const frontBump = new THREE.Mesh(new THREE.BoxGeometry(2.34, 0.36, 0.24), assets.bumperMat);
    frontBump.position.set(0, 0.62, -3.78);
    const grille = new THREE.Mesh(new THREE.BoxGeometry(1.50, 0.80, 0.08), grilleMat);
    grille.position.set(0, 1.24, -3.74);
    group.add(frontBump, grille);
    [1.02, 1.18, 1.34, 1.50].forEach((gy) => {
      const slat = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.04, 0.10), chromeMat);
      slat.position.set(0, gy, -3.75);
      group.add(slat);
    });
    const sunVisor = new THREE.Mesh(new THREE.BoxGeometry(2.22, 0.12, 0.24), assets.bumperMat);
    sunVisor.position.set(0, 2.54, -3.72);
    sunVisor.rotation.x = 0.25;
    group.add(sunVisor);
    [-1.14, 1.14].forEach((sx) => {
      const cabSideWin = new THREE.Mesh(new THREE.PlaneGeometry(1.12, 0.72), assets.glassMat);
      cabSideWin.position.set(sx, 2.08, -2.96);
      cabSideWin.rotation.y = sx > 0 ? Math.PI / 2 : -Math.PI / 2;
      group.add(cabSideWin);
    });
    [-0.78, 0.78].forEach((lx) => {
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.20, 0.08), assets.headMat);
      head.position.set(lx, 0.86, -3.78);
      group.add(head);
    });
    [-0.72, -0.24, 0.24, 0.72].forEach((mx) => {
      const marker = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.08, 0.08), markerAmberMat);
      marker.position.set(mx, 2.98, -2.98);
      group.add(marker);
    });

    // Twin chrome vertical exhaust stacks behind cab + tall side mirrors
    [-1.08, 1.08].forEach((ex) => {
      const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.065, 2.45, 10), chromeMat);
      stack.position.set(ex, 2.08, -1.62);
      const mirrorArm = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.06, 0.06), assets.bumperMat);
      mirrorArm.position.set(ex * 1.12, 2.18, -3.38);
      const mirrorFace = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.44, 0.08), assets.bumperMat);
      mirrorFace.position.set(ex * 1.24, 2.12, -3.36);
      group.add(stack, mirrorArm, mirrorFace);
    });

    // Corrugated / Ribbed Cargo Trailer Box (clearly separated from cab by chassis gap!)
    const trailer = new THREE.Mesh(new THREE.BoxGeometry(2.40, 2.75, 5.28), cargoMat);
    trailer.position.set(0, 2.28, 1.20);
    trailer.castShadow = true;
    trailer.receiveShadow = true;
    group.add(trailer);

    // Vertical corrugated structural ribs along both sides + rear cargo door seam & locking bars
    for (let rz = -1.2; rz <= 3.6; rz += 0.6) {
      [-1.215, 1.215].forEach((rx) => {
        const rib = new THREE.Mesh(new THREE.BoxGeometry(0.04, 2.58, 0.09), ribMat);
        rib.position.set(rx, 2.28, rz);
        group.add(rib);
      });
    }
    const doorSeam = new THREE.Mesh(new THREE.BoxGeometry(0.04, 2.66, 0.04), assets.bumperMat);
    doorSeam.position.set(0, 2.28, 3.85);
    group.add(doorSeam);
    [-0.38, 0.38].forEach((lx) => {
      const lockBar = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 2.56, 8), chromeMat);
      lockBar.position.set(lx, 2.28, 3.86);
      group.add(lockBar);
    });

    // Side underrun safety bars between front & rear axles
    [-1.12, 1.12].forEach((sx) => {
      [0.58, 0.80].forEach((sy) => {
        const bar = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.07, 2.6), chromeMat);
        bar.position.set(sx, sy, -0.35);
        group.add(bar);
      });
    });

    // Rear hazard reflector stripes, mudflaps, plate, twin red taillights
    const stripeA = new THREE.Mesh(new THREE.BoxGeometry(2.28, 0.16, 0.05), reflectorStripeMat);
    stripeA.position.set(0, 0.94, 3.85);
    const stripeB = new THREE.Mesh(new THREE.BoxGeometry(2.28, 0.12, 0.05), hazardRedMat);
    stripeB.position.set(0, 1.09, 3.85);
    const rearPlate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.16, 0.04), plateMat);
    rearPlate.position.set(0, 0.68, 3.86);
    group.add(stripeA, stripeB, rearPlate);
    [-0.92, 0.92].forEach((fx) => {
      const mudflap = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.46, 0.05), assets.tireMat);
      mudflap.position.set(fx, 0.40, 3.45);
      const tail = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.18, 0.06), assets.tailMat);
      tail.position.set(fx, 0.72, 3.86);
      group.add(mudflap, tail);
    });

    // Front steer axle + DUAL rear tandem axles with alloy rims
    [[-1.08, -2.62], [1.08, -2.62], [-1.08, 1.48], [1.08, 1.48], [-1.08, 2.68], [1.08, 2.68]].forEach(([wx, wz]) =>
      addAlloyWheel(group, wheels, assets.tireMat, assets.rimMat, wx, 0.48, wz, 0.48, 0.32)
    );
  }

  // Amber turn indicator lenses + brake/tail halos + warm headlight halos (NO fake cone triangles!)
  const rearZ = type === 'truck' ? 3.88 : (type === 'suv' ? 2.41 : 2.28);
  const frontZ = type === 'truck' ? -3.80 : (type === 'suv' ? -2.42 : -2.29);
  const indY = type === 'truck' ? 0.72 : (type === 'suv' ? 0.94 : 0.80);
  const indX = type === 'truck' ? 1.08 : (type === 'suv' ? 0.88 : 0.82);

  const indMatL = new THREE.MeshBasicMaterial({ color: 0x3b2a08 });
  const indMatR = new THREE.MeshBasicMaterial({ color: 0x3b2a08 });
  const indGeo = new THREE.BoxGeometry(0.18, 0.16, 0.07);
  const indL = new THREE.Mesh(indGeo, indMatL);
  indL.position.set(-indX, indY, rearZ);
  const indR = new THREE.Mesh(indGeo, indMatR);
  indR.position.set(indX, indY, rearZ);
  group.add(indL, indR);

  const indHaloL = assets.makeGlowSprite(assets.glowAmberTex, 0xffb300, 0.9);
  indHaloL.scale.set(1.15, 1.15, 1);
  indHaloL.position.set(-indX, indY, rearZ + 0.12);
  indHaloL.visible = false;
  const indHaloR = assets.makeGlowSprite(assets.glowAmberTex, 0xffb300, 0.9);
  indHaloR.scale.set(1.15, 1.15, 1);
  indHaloR.position.set(indX, indY, rearZ + 0.12);
  indHaloR.visible = false;
  group.add(indHaloL, indHaloR);

  const tailHalos = [-indX * 0.78, indX * 0.78].map((lx) => {
    const h = assets.makeGlowSprite(assets.glowRedTex, 0xff2222, 0.44);
    h.scale.set(1.35, 0.9, 1);
    h.position.set(lx, indY, rearZ + 0.14);
    group.add(h);
    return h;
  });

  const headHalos = [-indX * 0.72, indX * 0.72].map((lx) => {
    const h = assets.makeGlowSprite(assets.glowWhiteTex, 0xfff0c8, 0.42);
    h.scale.set(0.85, 0.65, 1);
    h.position.set(lx, indY, frontZ - 0.12);
    h.visible = false;
    group.add(h);
    return h;
  });

  // Ground contact shadow
  const cShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(halfWidth * 2.45, halfLength * 2.25),
    new THREE.MeshBasicMaterial({ map: assets.shadowTexture, transparent: true, opacity: 0.56, depthWrite: false })
  );
  cShadow.rotation.x = -Math.PI / 2;
  cShadow.position.y = 0.02;
  group.add(cShadow);

  return {
    group,
    wheels,
    halfWidth,
    halfLength,
    type,
    indMatL,
    indMatR,
    indHaloL,
    indHaloR,
    tailHalos,
    headHalos,
  };
}

export interface LoadedTrafficModel {
  template: THREE.Group;
  lengthZ: number;
  widthX: number;
  halfLength: number;
  halfWidth: number;
}

/**
 * Optionally probes /models/car.glb and /models/truck.glb via HEAD so if the user drops
 * custom GLB vehicles into public/models/, they auto-load & normalize with ZERO 404 console errors when absent.
 * - Wraps normalized GLB in an inner container rotated by `rotateY` (e.g. Math.PI for car.glb)
 * - Disables castShadow & receiveShadow on all high-poly meshes for smooth 60 FPS
 * - Returns real scaled Box3 lengthZ & widthX for strict collision & spacing math
 */
export function tryLoadOptionalTrafficModel(
  url: string,
  targetLen: number,
  rotateY = 0
): Promise<LoadedTrafficModel | null> {
  return fetch(url, { method: 'HEAD' })
    .then((res) => {
      if (!res.ok) return null;
      return new Promise<LoadedTrafficModel | null>((resolve) => {
        new GLTFLoader().load(
          url,
          (gltf: GLTF) => {
            try {
              const raw = gltf.scene;
              const wrap = new THREE.Group();
              const orientGroup = new THREE.Group();
              const norm = new THREE.Group();

              // Disable expensive real-time shadows on all high-poly traffic GLB meshes
              raw.traverse((obj) => {
                if ((obj as THREE.Mesh).isMesh) {
                  const m = obj as THREE.Mesh;
                  m.castShadow = false;
                  m.receiveShadow = false;
                  const mat = m.material as THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[];
                  const fixMat = (one: THREE.MeshStandardMaterial) => {
                    if (!one) return;
                    if (one.map) one.map.colorSpace = THREE.SRGBColorSpace;
                    if (one.emissiveMap) one.emissiveMap.colorSpace = THREE.SRGBColorSpace;
                    if (typeof one.envMapIntensity === 'number') one.envMapIntensity = 0.72;
                  };
                  if (Array.isArray(mat)) mat.forEach(fixMat);
                  else fixMat(mat);
                }
              });

              norm.add(raw);
              norm.updateMatrixWorld(true);
              const box = new THREE.Box3().setFromObject(norm);
              const size = new THREE.Vector3();
              box.getSize(size);
              const maxSpan = Math.max(size.x, size.z, 0.01);
              if (size.x > size.z) norm.rotation.y = Math.PI / 2;
              norm.scale.setScalar(targetLen / maxSpan);
              norm.updateMatrixWorld(true);

              const sBox = new THREE.Box3().setFromObject(norm);
              const sCtr = new THREE.Vector3();
              sBox.getCenter(sCtr);
              norm.position.set(-sCtr.x, -sBox.min.y, -sCtr.z);

              // Rotate inner container group (e.g., Math.PI fixes car.glb facing backward!)
              orientGroup.rotation.y = rotateY;
              orientGroup.add(norm);
              wrap.add(orientGroup);
              wrap.updateMatrixWorld(true);

              const finalBox = new THREE.Box3().setFromObject(wrap);
              const finalSize = new THREE.Vector3();
              finalBox.getSize(finalSize);
              const lengthZ = Math.max(1.5, finalSize.z);
              const widthX = Math.max(1.0, finalSize.x);

              resolve({
                template: wrap,
                lengthZ,
                widthX,
                halfLength: lengthZ * 0.5,
                halfWidth: widthX * 0.5,
              });
            } catch {
              resolve(null);
            }
          },
          undefined,
          () => resolve(null)
        );
      });
    })
    .catch(() => null);
}
