import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { buildLobbyStandingRacer, buildSportsBike, loadSuperbikeTemplate, type BikeSkinConfig, type BuiltBike, type RacerSuitConfig } from './superbike.ts';
import { DEFAULT_SEATED_POSE, disposeObject3D, instantiateRacerFromTemplate, loadRacerTemplate, type RacerGlbRig, type RiderPoseParams } from './racer.ts';
import { createMultiPartTrafficVehicle, tryLoadOptionalTrafficModel } from './trafficModels.ts';
import { buildInviteUrl, generateRoomCode, makeLocalPlayerId, normalizeRoomCode, RoomSyncSession, type RoomState } from './roomSync.ts';
import { getRedirectResult, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from '../firebase.ts';
import { fetchTopLeaderboard, loadAndMergeCloudProfile, saveCloudProfile } from './cloudSave.ts';

let initialized = false;

export function initAsphaltSquadRaces(): () => void {
  if (initialized) return () => {};
  initialized = true;

  const cleanupCtrl = new AbortController();
  const winSig = { signal: cleanupCtrl.signal };
  let disposed = false;

  // ===== 3-STAGE LAUNCH FLOW: splash -> auth -> lobby -> race =====
  let appStage: 'splash' | 'auth' | 'lobby' | 'race' = 'splash';
  let assetsReady = false;
  let initialAuthResolved = false;
  let splashDismissed = false;
  let guestModeSelected = false;
  try {
    guestModeSelected = sessionStorage.getItem('asr_guest_mode') === '1';
  } catch {}

  const elAuthScreen = document.getElementById('auth-screen');
  const elGoatSplash = document.getElementById('goat-splash');
  const elGoatFill = document.getElementById('goat-progress-fill');
  const elGoatPct = document.getElementById('goat-progress-pct');
  const elGoatStatus = document.getElementById('goat-status-text');
  const splashStartMs = performance.now();
  let splashMaxPct = 8;

  const setSplashProgress = (pct: number, status?: string) => {
    splashMaxPct = Math.max(splashMaxPct, Math.min(100, Math.round(pct)));
    if (elGoatFill) elGoatFill.style.width = `${splashMaxPct}%`;
    if (elGoatPct) elGoatPct.textContent = `${splashMaxPct}%`;
    if (status && elGoatStatus) elGoatStatus.textContent = status;
  };

  const revealAuthScreenIfReady = () => {
    if (splashDismissed || !assetsReady || !initialAuthResolved) return;
    splashDismissed = true;
    setSplashProgress(100, 'READY...');
    const elapsed = performance.now() - splashStartMs;
    const minWait = Math.max(0, 4200 - elapsed); // Hold ~3.5–4.2s so the ghostly GOAT GAMING intro shines cleanly
    window.setTimeout(() => {
      if (disposed) return;
      appStage = 'auth';
      // Always reveal Stage 2 (auth) — NEVER skip straight to Lobby!
      if (elAuthScreen) elAuthScreen.classList.remove('hidden');
      const elLob = document.getElementById('lobby-overlay');
      if (elLob) elLob.classList.add('hidden');
      if (elGoatSplash) {
        elGoatSplash.classList.add('dissolve');
        window.setTimeout(() => {
          elGoatSplash.classList.add('gone');
        }, 1250);
      }
    }, minWait);
  };

  const markAssetsReady = () => {
    assetsReady = true;
    revealAuthScreenIfReady();
  };

  const markAuthResolved = () => {
    if (initialAuthResolved) return;
    initialAuthResolved = true;
    revealAuthScreenIfReady();
  };

  THREE.DefaultLoadingManager.onStart = (_url, loaded, total) => {
    setSplashProgress(Math.max(12, (loaded / Math.max(1, total)) * 88), 'LOADING 3D ASSETS...');
  };
  THREE.DefaultLoadingManager.onProgress = (url, loaded, total) => {
    const pct = Math.max(15, (loaded / Math.max(1, total)) * 96);
    const shortName = url.split('/').pop()?.toUpperCase() || 'ASSETS';
    setSplashProgress(pct, `LOADING ${shortName}...`);
  };
  THREE.DefaultLoadingManager.onLoad = () => {
    markAssetsReady();
  };
  THREE.DefaultLoadingManager.onError = () => {
    setSplashProgress(Math.min(95, splashMaxPct + 8));
  };
  // Quick ~2s auth-check fallback so offline players never hang on splash
  window.setTimeout(markAuthResolved, 2000);
  // Safe asset fallback timeout so splash NEVER hangs regardless of network speed
  window.setTimeout(markAssetsReady, 7500);
  setSplashProgress(12, 'INITIALIZING 3D ENGINE...');
// =========================================================================
// 1. CONSTANTS & GAME CONFIG
// =========================================================================
const DEFAULT_RACE_DISTANCE = 3000;
const ROOM_LAP_DISTANCE = 5000;
const BIOMES = [
  { id: 'nature', name: 'NATURE HIGHWAY', short: 'NATURE', sub: 'Peaks & Pines' },
  { id: 'city',   name: 'CITY CIRCUIT',   short: 'CITY',   sub: 'Skyscrapers & Neon' },
  { id: 'desert', name: 'DESERT HIGHWAY', short: 'DESERT', sub: 'Dunes & Mesas' },
  { id: 'snow',   name: 'SNOW VALLEY',    short: 'SNOW',   sub: 'Icy Peaks & Snow' },
];
const BIOME_IDS = BIOMES.map((b) => b.id);
function getBiomeInfo(id: string) {
  return BIOMES.find((b) => b.id === id) || BIOMES[0];
}
function getLevelRaceDistance(level: number) {
  // Scales smoothly from 3,000m at Level 1 up to 5,000m (in crisp 100m steps)
  return Math.min(5000, 3000 + Math.floor((Math.max(1, level) - 1) / 2) * 100);
}
const LANE_CENTERS = [-5.4, -1.8, 1.8, 5.4];
const LANE_WIDTH = 3.6;
const ROAD_HALF_WIDTH = 7.8;
const PLAYABLE_X_LIMIT = 6.75;

// Realistic superbike 6-gear acceleration physics (~3.55s 0 -> 100 km/h under normal throttle)
const ACCEL_RATE = 8.4;
const NITRO_ACCEL_RATE = 14.5;
const COAST_DECEL = 6.2;
const MIN_CRUISE_SPEED = 0;            // Start cleanly from standstill (0 km/h)
const NEAR_MISS_MIN_SPEED = 100 / 3.6; // 100 km/h threshold
const NEAR_MISS_LATERAL_PAD = 1.25;    // meters outside collision box

const SEGMENT_LEN = 45;
const SEGMENT_COUNT = 30;              // 1,350m extended visible highway pool

// Reusable math helpers (zero GC inside render loop)
const _vec3A = new THREE.Vector3();
const _vec3B = new THREE.Vector3();
const _colorA = new THREE.Color();

// =========================================================================
// 2. RENDERER, SOFTWARE-WEBGL GUARD & SCENE SETUP
// =========================================================================
const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;

const isSoftwareGl = (function () {
  try {
    const probe = document.createElement('canvas').getContext('webgl2') ||
                  document.createElement('canvas').getContext('webgl');
    if (!probe) return true;
    const ext = probe.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
    const gpu = String(probe.getParameter(param) || '');
    const lose = probe.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch (e) {
    return true;
  }
})();

const renderer = new THREE.WebGLRenderer({
  canvas: canvas,
  antialias: !isSoftwareGl,
  powerPreference: 'high-performance',
});

renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.95;
renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 1.5));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = !isSoftwareGl;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const maxAnisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy ? renderer.capabilities.getMaxAnisotropy() : 1);

function setTexColorSpace(tex: THREE.Texture): THREE.Texture {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

const scene = new THREE.Scene();
const sceneBgColor = new THREE.Color(0x3b82f6);
scene.background = sceneBgColor;
// Horizon-only fog (never obscures the road, bike, or nearby scenery!)
scene.fog = new THREE.Fog(0x7fb5e8, 320, 1450);

const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.08, 2200);
camera.position.set(0, 2.35, 5.4);

// Soft Additive Radial Bloom Halo Texture (zero post-processing pass cost)
function createGlowTexture(innerRgba: string, midRgba: string) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  g.addColorStop(0.0, innerRgba);
  g.addColorStop(0.28, midRgba);
  g.addColorStop(1.0, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return setTexColorSpace(new THREE.CanvasTexture(c));
}
const glowWhiteTex = createGlowTexture('rgba(255,250,235,0.95)', 'rgba(255,230,175,0.45)');
const glowWarmTex = createGlowTexture('rgba(255,220,140,0.92)', 'rgba(255,155,60,0.38)');
const glowRedTex = createGlowTexture('rgba(255,95,95,0.95)', 'rgba(255,20,20,0.42)');
const glowAmberTex = createGlowTexture('rgba(255,200,70,0.95)', 'rgba(245,130,11,0.42)');
const glowCyanTex = createGlowTexture('rgba(165,243,252,0.95)', 'rgba(6,182,212,0.45)');
const glowSmokeTex = createGlowTexture('rgba(215,225,235,0.68)', 'rgba(155,168,184,0.28)');

// Track bloom halo sprites so Graphics Quality toggle (High / Medium) can scale them
const bloomHaloMaterials: THREE.SpriteMaterial[] = [];
function makeGlowSprite(tex: THREE.Texture, colorHex: number, baseOpacity: number) {
  const mat = new THREE.SpriteMaterial({
    map: tex,
    color: colorHex,
    transparent: true,
    opacity: baseOpacity,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  mat.userData.baseOpacity = baseOpacity;
  bloomHaloMaterials.push(mat);
  return new THREE.Sprite(mat);
}

// RoomEnvironment via PMREMGenerator fallback, plus cached 360 HDRI from /textures/sky.hdr via RGBELoader
let pmremGenerator: THREE.PMREMGenerator | null = null;
let cachedHdriEnvTex: THREE.Texture | null = null;
let cachedHdriBgTex: THREE.Texture | null = null;
try {
  pmremGenerator = new THREE.PMREMGenerator(renderer);
  pmremGenerator.compileEquirectangularShader();
  const roomEnvTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = roomEnvTex;
  scene.environmentIntensity = 0.82;
} catch (err) {
  console.warn('RoomEnvironment setup failed; continuing with direct lights:', err);
}

(function loadPolyHavenHdriOnce() {
  try {
    if (!pmremGenerator) return;
    fetch('/textures/sky.hdr', { method: 'HEAD' })
      .then((res) => {
        if (!res.ok || !pmremGenerator) return;
        const rgbeLoader = new RGBELoader();
        rgbeLoader.load(
          '/textures/sky.hdr',
          (hdrTex) => {
            try {
              hdrTex.mapping = THREE.EquirectangularReflectionMapping;
              const envRT = pmremGenerator!.fromEquirectangular(hdrTex);
              cachedHdriEnvTex = envRT.texture;
              cachedHdriBgTex = hdrTex;
              scene.environment = cachedHdriEnvTex;
              scene.environmentIntensity = 0.82;
              scene.backgroundIntensity = 0.82;
              // Re-apply active environment if already on an outdoor race map
              if (typeof applyMapPreset === 'function' && typeof game !== 'undefined' && game.phase !== 'lobby') {
                applyMapPreset(game.activeWeather, game.activeBiome);
              }
            } catch (err) {
              console.warn('Failed to process /textures/sky.hdr:', err);
            }
          },
          undefined,
          () => {
            // Keep RoomEnvironment fallback silently
          }
        );
      })
      .catch(() => {
        // Keep RoomEnvironment fallback silently
      });
  } catch (err) {
    console.warn('HDRI loader skipped:', err);
  }
})();

// =========================================================================
// 3. SKY DOMES, WEATHER LIGHTING RIG & 3D LOBBY TURNTABLE STAGE
// =========================================================================
const highwayWorldGroup = new THREE.Group();
scene.add(highwayWorldGroup);

function makeSkyTexture(preset: string) {
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 512;
  skyCanvas.height = 512;
  const ctx = skyCanvas.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  if (preset === 'night' || preset === 'city_sunset') {
    // Deep twilight indigo sky (#0b132b)
    grad.addColorStop(0.0, '#050918');
    grad.addColorStop(0.28, '#0b132b');
    grad.addColorStop(0.50, '#14224a');
    grad.addColorStop(0.66, '#1f3366');
    grad.addColorStop(0.75, '#0f1b38');
    grad.addColorStop(1.0, '#050916');
  } else if (preset === 'rain') {
    grad.addColorStop(0.0, '#1b2838');
    grad.addColorStop(0.32, '#2d4057');
    grad.addColorStop(0.55, '#465d78');
    grad.addColorStop(0.69, '#5e7691');
    grad.addColorStop(0.78, '#2d3b4b');
    grad.addColorStop(1.0, '#141e29');
  } else if (preset === 'desert_sunset') {
    // Rich azure sky melting into bright golden desert horizon
    grad.addColorStop(0.0, '#1e5aa8');
    grad.addColorStop(0.28, '#3b82d6');
    grad.addColorStop(0.48, '#88b9e6');
    grad.addColorStop(0.62, '#f5c278');
    grad.addColorStop(0.70, '#ffd894');
    grad.addColorStop(0.77, '#c78c46');
    grad.addColorStop(1.0, '#6b4220');
  } else if (preset === 'snow_sunset') {
    // Bright crisp alpine blue sky
    grad.addColorStop(0.0, '#0f4c9c');
    grad.addColorStop(0.28, '#2563eb');
    grad.addColorStop(0.50, '#60a5fa');
    grad.addColorStop(0.66, '#bae6fd');
    grad.addColorStop(0.74, '#e0f2fe');
    grad.addColorStop(1.0, '#7ea2c7');
  } else {
    // Vibrant blue Nature Highway sky with crisp horizon clouds
    grad.addColorStop(0.0, '#0f4c9e');
    grad.addColorStop(0.28, '#1d6fd6');
    grad.addColorStop(0.50, '#55a2f2');
    grad.addColorStop(0.66, '#b5dcfb');
    grad.addColorStop(0.74, '#dbeafe');
    grad.addColorStop(0.80, '#5c7c4f');
    grad.addColorStop(1.0, '#203820');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  if (preset === 'night' || preset === 'city_sunset') {
    ctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
    for (let i = 0; i < 110; i++) {
      const sx = (i * 97 + 23) % 512;
      const sy = (i * 53 + 11) % 240;
      const r = (i % 4 === 0) ? 1.8 : 1.0;
      ctx.fillRect(sx, sy, r, r);
    }
  } else if (preset === 'rain') {
    ctx.fillStyle = 'rgba(205, 220, 236, 0.18)';
    for (let i = 0; i < 20; i++) {
      const x = (i * 83) % 512;
      const y = 140 + (i % 7) * 20;
      ctx.beginPath();
      ctx.ellipse(x, y, 95 + (i % 3) * 26, 13, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.24)';
    for (let i = 0; i < 22; i++) {
      const x = (i * 79) % 512;
      const y = 155 + (i % 6) * 22;
      ctx.beginPath();
      ctx.ellipse(x, y, 68 + (i % 4) * 24, 7 + (i % 3) * 3, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return setTexColorSpace(new THREE.CanvasTexture(skyCanvas));
}

const skyTextures: Record<string, THREE.Texture> = {
  sunset: makeSkyTexture('sunset'),
  desert_sunset: makeSkyTexture('desert_sunset'),
  city_sunset: makeSkyTexture('city_sunset'),
  snow_sunset: makeSkyTexture('snow_sunset'),
  night: makeSkyTexture('night'),
  rain: makeSkyTexture('rain'),
};

const skyDomeMat = new THREE.MeshBasicMaterial({ map: skyTextures.sunset, side: THREE.BackSide, fog: false, depthWrite: false });
const skyDome = new THREE.Mesh(new THREE.SphereGeometry(1750, 32, 24), skyDomeMat);
skyDome.renderOrder = -10;
scene.add(skyDome);

// Horizon Sun / Moon: solid glowing golden sphere core + smooth seamless radial glow halos
const sunRadialGlowTex = (function () {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  g.addColorStop(0.0, 'rgba(255,252,232,1.0)');
  g.addColorStop(0.18, 'rgba(255,236,162,0.95)');
  g.addColorStop(0.42, 'rgba(255,196,86,0.48)');
  g.addColorStop(0.72, 'rgba(255,148,48,0.14)');
  g.addColorStop(1.0, 'rgba(255,120,20,0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return setTexColorSpace(new THREE.CanvasTexture(c));
})();

const sunGroup = new THREE.Group();
sunGroup.position.set(160, 210, -1420);

const sunCoreMat = new THREE.MeshBasicMaterial({
  color: 0xfff8d6,
  fog: false,
  depthWrite: false,
  toneMapped: false,
});
const sunCore = new THREE.Mesh(new THREE.SphereGeometry(52, 32, 24), sunCoreMat);
sunCore.renderOrder = -5;

const sunHalo = makeGlowSprite(sunRadialGlowTex, 0xffd166, 0.88);
sunHalo.scale.set(270, 270, 1);
sunHalo.material.toneMapped = false;
sunHalo.renderOrder = -6;
const sunHaloMat = sunHalo.material;

const sunCorona = makeGlowSprite(sunRadialGlowTex, 0xffdf8e, 0.56);
sunCorona.scale.set(560, 560, 1);
sunCorona.material.toneMapped = false;
sunCorona.renderOrder = -7;

sunGroup.add(sunCorona, sunHalo, sunCore);
scene.add(sunGroup);

// Low AmbientLight (max 0.35) + crisp directional sun key & cool sky rim for rich RGB contrast
const ambientLight = new THREE.AmbientLight(0xdce8f8, 0.24);
scene.add(ambientLight);

const hemiLight = new THREE.HemisphereLight(0x88b8f0, 0x263222, 0.58);
scene.add(hemiLight);

const sunKeyLight = new THREE.DirectionalLight(0xfff1d6, 2.35);
sunKeyLight.position.set(22, 34, -44);
sunKeyLight.castShadow = !isSoftwareGl;
sunKeyLight.shadow.mapSize.width = isSoftwareGl ? 512 : 2048;
sunKeyLight.shadow.mapSize.height = isSoftwareGl ? 512 : 2048;
sunKeyLight.shadow.camera.near = 2;
sunKeyLight.shadow.camera.far = 165;
sunKeyLight.shadow.camera.left = -26;
sunKeyLight.shadow.camera.right = 26;
sunKeyLight.shadow.camera.top = 36;
sunKeyLight.shadow.camera.bottom = -36;
sunKeyLight.shadow.bias = -0.0004;
sunKeyLight.shadow.normalBias = 0.025;
scene.add(sunKeyLight);
scene.add(sunKeyLight.target);

const rimLight = new THREE.DirectionalLight(0x9ec5fe, 0.65);
rimLight.position.set(-16, 18, 26);
scene.add(rimLight);

// Free Fire-Style 4-Sided Modern Glass Showroom Garage (14m x 14m x 5.4m)
const lobbyStageGroup = new THREE.Group();
scene.add(lobbyStageGroup);

function createShowroomMarbleTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#121418';
  ctx.fillRect(0, 0, 512, 512);

  // Soft cloudy epoxy/marble shading
  for (let i = 0; i < 24; i++) {
    const gx = (i * 97) % 512;
    const gy = (i * 173) % 512;
    const gr = 70 + (i % 5) * 28;
    const grad = ctx.createRadialGradient(gx, gy, 8, gx, gy, gr);
    grad.addColorStop(0, i % 2 === 0 ? 'rgba(148,163,184,0.09)' : 'rgba(15,23,42,0.18)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 512);
  }

  // Fine silver-grey diagonal marble veining
  ctx.strokeStyle = 'rgba(203,213,225,0.11)';
  ctx.lineWidth = 1.4;
  for (let v = 0; v < 14; v++) {
    ctx.beginPath();
    let vx = (v * 61) % 512;
    let vy = 0;
    ctx.moveTo(vx, vy);
    for (let s = 1; s <= 12; s++) {
      vx += Math.sin(v * 2.1 + s * 0.9) * 26 + 10;
      vy = (s / 12) * 512;
      ctx.lineTo(vx, vy);
    }
    ctx.stroke();
  }

  // Crisp architectural large-format tile seams
  ctx.strokeStyle = 'rgba(148,163,184,0.16)';
  ctx.lineWidth = 2;
  [0, 256].forEach((p) => {
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 512);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(512, p);
    ctx.stroke();
  });

  const tex = new THREE.CanvasTexture(c);
  setTexColorSpace(tex);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  return tex;
}

function createTelemetryBoardTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 320;
  const ctx = c.getContext('2d')!;
  const bg = ctx.createLinearGradient(0, 0, 0, 320);
  bg.addColorStop(0, '#091224');
  bg.addColorStop(1, '#0f1c36');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 320);

  // Border glow
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, 496, 304);

  ctx.fillStyle = '#f59e0b';
  ctx.font = 'bold 18px system-ui, sans-serif';
  ctx.fillText('ASPHALT SQUAD RACES  ·  DYNO TELEMETRY', 24, 42);

  ctx.strokeStyle = 'rgba(148,163,184,0.22)';
  ctx.lineWidth = 1;
  for (let gx = 24; gx <= 488; gx += 46) {
    ctx.beginPath(); ctx.moveTo(gx, 70); ctx.lineTo(gx, 224); ctx.stroke();
  }
  for (let gy = 70; gy <= 224; gy += 38) {
    ctx.beginPath(); ctx.moveTo(24, gy); ctx.lineTo(488, gy); ctx.stroke();
  }

  // Torque/Power dyno curve
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(24, 212);
  ctx.bezierCurveTo(130, 198, 220, 108, 350, 86);
  ctx.bezierCurveTo(415, 76, 455, 96, 488, 114);
  ctx.stroke();

  ctx.strokeStyle = '#fb923c';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(24, 198);
  ctx.bezierCurveTo(150, 134, 260, 128, 390, 152);
  ctx.bezierCurveTo(435, 160, 465, 174, 488, 188);
  ctx.stroke();

  // Bottom stat readouts
  ctx.fillStyle = 'rgba(15,23,42,0.85)';
  ctx.fillRect(24, 244, 144, 52);
  ctx.fillRect(184, 244, 144, 52);
  ctx.fillRect(344, 244, 144, 52);

  ctx.fillStyle = '#94a3b8';
  ctx.font = 'bold 11px system-ui, sans-serif';
  ctx.fillText('PEAK POWER', 36, 264);
  ctx.fillText('REDLINE RPM', 196, 264);
  ctx.fillText('AERODYNAMICS', 356, 264);

  ctx.fillStyle = '#22d3ee';
  ctx.font = 'bold 20px system-ui, sans-serif';
  ctx.fillText('214 HP', 36, 286);
  ctx.fillStyle = '#fbbf24';
  ctx.fillText('14,500', 196, 286);
  ctx.fillStyle = '#34d399';
  ctx.fillText('0.28 Cd', 356, 286);

  const tex = new THREE.CanvasTexture(c);
  setTexColorSpace(tex);
  return tex;
}

function createShowroomSkyTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  // Deep twilight indigo sky (#0b132b)
  g.addColorStop(0.0, '#040814');
  g.addColorStop(0.30, '#0b132b');
  g.addColorStop(0.50, '#132147');
  g.addColorStop(0.62, '#1e3263');
  g.addColorStop(0.72, '#0f1c3d');
  g.addColorStop(1.0, '#050a18');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);

  // Crisp twilight stars above horizon
  ctx.fillStyle = 'rgba(241,245,249,0.82)';
  for (let i = 0; i < 120; i++) {
    const sx = (i * 197 + 31) % 512;
    const sy = (i * 89 + 13) % 102;
    const sr = i % 7 === 0 ? 1.5 : 0.85;
    ctx.beginPath();
    ctx.arc(sx, sy, sr, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  setTexColorSpace(tex);
  return tex;
}

function createShowroomSkylineTex(accent = '#00f5d4') {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  // Architectural glass curtain-wall gradient facade
  const bg = ctx.createLinearGradient(0, 0, 0, 512);
  bg.addColorStop(0, '#0a1226');
  bg.addColorStop(0.65, '#111d38');
  bg.addColorStop(1, '#091022');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 256, 512);

  // Sleek horizontal floor slab mullions & subtle vertical glass fins
  for (let y = 0; y < 512; y += 16) {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(0, y, 256, 4);
    const bandLit = ((y / 16) * 13) % 5 !== 0;
    if (bandLit) {
      const bandGrad = ctx.createLinearGradient(0, y + 4, 256, y + 4);
      bandGrad.addColorStop(0, 'rgba(30,58,108,0.28)');
      bandGrad.addColorStop(0.45, ((y / 16) % 3 === 0) ? 'rgba(255,208,0,0.45)' : 'rgba(56,189,248,0.38)');
      bandGrad.addColorStop(1, 'rgba(15,23,42,0.2)');
      ctx.fillStyle = bandGrad;
      ctx.fillRect(8, y + 5, 240, 9);
    }
  }
  for (let x = 0; x < 256; x += 32) {
    ctx.fillStyle = 'rgba(7, 11, 24, 0.72)';
    ctx.fillRect(x, 0, 3, 512);
  }
  // Vertical architectural neon accent strips
  ctx.fillStyle = accent;
  ctx.fillRect(4, 0, 4, 512);
  ctx.fillRect(248, 0, 4, 512);
  ctx.fillRect(0, 6, 256, 5);

  const tex = new THREE.CanvasTexture(c);
  setTexColorSpace(tex);
  return tex;
}

// Exterior Twilight Indigo Sky Dome & Scenic Overlook Terrace
const showroomSkyTex = createShowroomSkyTexture();
const showroomSkyDome = new THREE.Mesh(
  new THREE.SphereGeometry(220, 28, 18),
  new THREE.MeshBasicMaterial({ map: showroomSkyTex, side: THREE.BackSide, fog: false, depthWrite: false })
);
showroomSkyDome.renderOrder = -12;
lobbyStageGroup.add(showroomSkyDome);

const terraceApron = new THREE.Mesh(
  new THREE.CircleGeometry(32, 48),
  new THREE.MeshStandardMaterial({ color: 0x0f131a, roughness: 0.65, metalness: 0.28 })
);
terraceApron.rotation.x = -Math.PI / 2;
terraceApron.position.y = -0.04;
lobbyStageGroup.add(terraceApron);

// Exterior 360-degree Layered Architectural Skyscrapers with Neon Accents (Cyan, Magenta, Gold)
const showroomSkylineGroup = new THREE.Group();
const showroomFacadeCyan = new THREE.MeshStandardMaterial({
  map: createShowroomSkylineTex('#00f5d4'),
  emissive: 0x00f5d4,
  emissiveIntensity: 0.16,
  roughness: 0.3,
  metalness: 0.65,
});
const showroomFacadeMagenta = new THREE.MeshStandardMaterial({
  map: createShowroomSkylineTex('#ff007f'),
  emissive: 0xff007f,
  emissiveIntensity: 0.15,
  roughness: 0.32,
  metalness: 0.62,
});
const showroomFacadeGold = new THREE.MeshStandardMaterial({
  map: createShowroomSkylineTex('#ffd000'),
  emissive: 0xffd000,
  emissiveIntensity: 0.14,
  roughness: 0.28,
  metalness: 0.68,
});
const srFacades = [showroomFacadeCyan, showroomFacadeMagenta, showroomFacadeGold];
const srNeonHex = [0x00f5d4, 0xff007f, 0xffd000];
const srNeonMats = srNeonHex.map((hx) => new THREE.MeshBasicMaterial({ color: hx }));
for (let i = 0; i < 36; i++) {
  const ang = (i / 36) * Math.PI * 2 + (i % 3) * 0.04;
  const dist = 30 + (i % 4) * 6.5;
  const w = 3.2 + (i % 3) * 1.4;
  const d = 3.2 + ((i + 1) % 3) * 1.3;
  const h = 14 + ((i * 9) % 32);
  const tGroup = new THREE.Group();
  tGroup.position.set(Math.cos(ang) * dist, -1.5, Math.sin(ang) * dist);
  tGroup.rotation.y = -ang + Math.PI * 0.5;
  const mat = srFacades[i % 3];
  const nMat = srNeonMats[i % 3];
  const baseTower = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  baseTower.position.y = h * 0.5;
  tGroup.add(baseTower);
  // Setback upper tier & illuminated crown trim
  const tierH = h * 0.32;
  const upperTier = new THREE.Mesh(new THREE.BoxGeometry(w * 0.68, tierH, d * 0.68), mat);
  upperTier.position.y = h + tierH * 0.45;
  tGroup.add(upperTier);
  const crown = new THREE.Mesh(new THREE.BoxGeometry(w * 0.72, 0.22, d * 0.72), nMat);
  crown.position.y = h + tierH * 0.9;
  tGroup.add(crown);
  if (i % 2 === 0) {
    const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.14, 5.5, 6), nMat);
    spire.position.y = h + tierH + 2.5;
    tGroup.add(spire);
  }
  showroomSkylineGroup.add(tGroup);
}
lobbyStageGroup.add(showroomSkylineGroup);

// Exterior 360-degree Distant Horizon Silhouette Ridges
const ridgeCount = 26;
const ridgeGeo = new THREE.ConeGeometry(1, 1, 6);
const ridgeMat = new THREE.MeshBasicMaterial({ color: 0x0f1a38, fog: true });
const showroomRidges = new THREE.InstancedMesh(ridgeGeo, ridgeMat, ridgeCount);
const _srDummy = new THREE.Object3D();
for (let i = 0; i < ridgeCount; i++) {
  const ang = (i / ridgeCount) * Math.PI * 2;
  const dist = 74 + (i % 3) * 10;
  const rad = 14 + (i % 4) * 4;
  const h = 18 + ((i * 11) % 24);
  _srDummy.position.set(Math.cos(ang) * dist, h * 0.35 - 2, Math.sin(ang) * dist);
  _srDummy.rotation.set(0, ang * 1.7, 0);
  _srDummy.scale.set(rad, h, rad * 0.72);
  _srDummy.updateMatrix();
  showroomRidges.setMatrixAt(i, _srDummy.matrix);
}
showroomRidges.instanceMatrix.needsUpdate = true;
if (typeof showroomRidges.computeBoundingSphere === 'function') showroomRidges.computeBoundingSphere();
else showroomRidges.frustumCulled = false;
lobbyStageGroup.add(showroomRidges);

// High-Contrast Dark Polished Charcoal Showroom Floor (#121418)
const showroomFloorTex = createShowroomMarbleTexture();
const lobbyFloor = new THREE.Mesh(
  new THREE.PlaneGeometry(14, 14),
  new THREE.MeshStandardMaterial({
    map: showroomFloorTex,
    color: 0x80858f,
    roughness: 0.16,
    metalness: 0.42,
  })
);
lobbyFloor.rotation.x = -Math.PI / 2;
lobbyFloor.receiveShadow = true;
lobbyStageGroup.add(lobbyFloor);

// Recessed perimeter floor glow frame
const floorAccentMat = new THREE.MeshBasicMaterial({ color: 0x00f5d4, transparent: true, opacity: 0.38 });
const floorRingOuter = new THREE.Mesh(new THREE.RingGeometry(3.55, 3.62, 64), floorAccentMat);
floorRingOuter.rotation.x = -Math.PI / 2;
floorRingOuter.position.y = 0.012;
lobbyStageGroup.add(floorRingOuter);

// Central Metallic Display Turntable
const turntableGroup = new THREE.Group();
lobbyStageGroup.add(turntableGroup);

const podiumBase = new THREE.Mesh(
  new THREE.CylinderGeometry(2.18, 2.48, 0.22, 48),
  new THREE.MeshStandardMaterial({ color: 0x161c2a, roughness: 0.28, metalness: 0.82 })
);
podiumBase.position.y = 0.11;
podiumBase.receiveShadow = true;
turntableGroup.add(podiumBase);

const podiumTopDeck = new THREE.Mesh(
  new THREE.CylinderGeometry(2.12, 2.12, 0.02, 48),
  new THREE.MeshStandardMaterial({ color: 0x222c3f, roughness: 0.24, metalness: 0.65 })
);
podiumTopDeck.position.y = 0.215;
podiumTopDeck.receiveShadow = true;
turntableGroup.add(podiumTopDeck);

const podiumTopRingMat = new THREE.MeshStandardMaterial({
  color: 0xf59e0b,
  emissive: 0xf59e0b,
  emissiveIntensity: 1.45,
  roughness: 0.2,
  metalness: 0.6,
});
const podiumRim = new THREE.Mesh(new THREE.TorusGeometry(2.17, 0.036, 12, 64), podiumTopRingMat);
podiumRim.rotation.x = Math.PI / 2;
podiumRim.position.y = 0.22;
turntableGroup.add(podiumRim);

const podiumInnerRing = new THREE.Mesh(
  new THREE.RingGeometry(1.45, 1.52, 48),
  new THREE.MeshBasicMaterial({ color: 0x22d3ee, side: THREE.DoubleSide, transparent: true, opacity: 0.72 })
);
podiumInnerRing.rotation.x = -Math.PI / 2;
podiumInnerRing.position.y = 0.228;
turntableGroup.add(podiumInnerRing);

// 4-Sided Floor-to-Ceiling Tinted Glass Walls + Dark Matte-Steel Structure
const SR_HALF = 7.0;
const SR_HEIGHT = 5.4;
const steelMat = new THREE.MeshStandardMaterial({ color: 0x161d29, roughness: 0.42, metalness: 0.82 });
const steelTrimMat = new THREE.MeshStandardMaterial({ color: 0x2a3548, roughness: 0.35, metalness: 0.85 });
const glassMat = new THREE.MeshPhysicalMaterial({
  color: 0x93c5fd,
  roughness: 0.05,
  metalness: 0.1,
  clearcoat: 1.0,
  clearcoatRoughness: 0.03,
  transparent: true,
  opacity: 0.18,
  depthWrite: false,
  side: THREE.DoubleSide,
});
const coveGlowMat = new THREE.MeshBasicMaterial({ color: 0xe0f2fe, transparent: true, opacity: 0.88 });
const ledPanelMat = new THREE.MeshBasicMaterial({ color: 0xf8fbff });

// 4 Corner Structural Pillars
[[-SR_HALF, -SR_HALF], [SR_HALF, -SR_HALF], [-SR_HALF, SR_HALF], [SR_HALF, SR_HALF]].forEach(([px, pz]) => {
  const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.36, SR_HEIGHT, 0.36), steelMat);
  pillar.position.set(px, SR_HEIGHT * 0.5, pz);
  lobbyStageGroup.add(pillar);
});

// Build each of the 4 glass walls (N, S, E, W)
[
  { x: 0, z: -SR_HALF, ry: 0 },
  { x: 0, z: SR_HALF, ry: Math.PI },
  { x: SR_HALF, z: 0, ry: -Math.PI / 2 },
  { x: -SR_HALF, z: 0, ry: Math.PI / 2 },
].forEach((side) => {
  const wall = new THREE.Group();
  wall.position.set(side.x, 0, side.z);
  wall.rotation.y = side.ry;

  // Base steel curb plinth
  const curb = new THREE.Mesh(new THREE.BoxGeometry(SR_HALF * 2, 0.28, 0.22), steelMat);
  curb.position.y = 0.14;
  wall.add(curb);

  // Top fascia header beam
  const header = new THREE.Mesh(new THREE.BoxGeometry(SR_HALF * 2, 0.38, 0.30), steelMat);
  header.position.y = SR_HEIGHT - 0.19;
  wall.add(header);

  // Soft perimeter LED cove strip along ceiling edge
  const cove = new THREE.Mesh(new THREE.BoxGeometry(SR_HALF * 2 - 0.8, 0.04, 0.06), coveGlowMat);
  cove.position.set(0, SR_HEIGHT - 0.4, 0.12);
  wall.add(cove);

  // 2 Intermediate vertical steel mullions (3 wide panoramic glass bays)
  [-2.33, 2.33].forEach((mx) => {
    const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.11, SR_HEIGHT - 0.62, 0.15), steelTrimMat);
    mullion.position.set(mx, 0.28 + (SR_HEIGHT - 0.66) * 0.5, 0);
    wall.add(mullion);
  });

  // High architectural transom bar
  const transom = new THREE.Mesh(new THREE.BoxGeometry(SR_HALF * 2 - 0.2, 0.07, 0.12), steelTrimMat);
  transom.position.set(0, 3.85, 0);
  wall.add(transom);

  // Floor-to-ceiling tinted glass sheet
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(SR_HALF * 2 - 0.3, SR_HEIGHT - 0.64), glassMat);
  glass.position.set(0, 0.28 + (SR_HEIGHT - 0.64) * 0.5, 0);
  glass.renderOrder = 2;
  wall.add(glass);

  lobbyStageGroup.add(wall);
});

// Architectural Roof / Ceiling with Steel Beams & Recessed White LED Light Strips
const ceilingSlab = new THREE.Mesh(
  new THREE.BoxGeometry(SR_HALF * 2 + 0.5, 0.24, SR_HALF * 2 + 0.5),
  new THREE.MeshStandardMaterial({ color: 0x0f1520, roughness: 0.72, metalness: 0.35 })
);
ceilingSlab.position.y = SR_HEIGHT + 0.12;
lobbyStageGroup.add(ceilingSlab);

[-4.2, 0, 4.2].forEach((bx) => {
  const beam = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.18, SR_HALF * 2), steelMat);
  beam.position.set(bx, SR_HEIGHT - 0.09, 0);
  lobbyStageGroup.add(beam);
});
[-2.8, 2.8].forEach((lz) => {
  [-3.8, 0, 3.8].forEach((lx) => {
    const ledBar = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.04, 0.18), ledPanelMat);
    ledBar.position.set(lx, SR_HEIGHT - 0.03, lz);
    lobbyStageGroup.add(ledBar);
  });
});

// Central overhead LED ring halo directly above the bike turntable
const ceilingHalo = new THREE.Mesh(
  new THREE.TorusGeometry(2.45, 0.045, 10, 64),
  ledPanelMat
);
ceilingHalo.rotation.x = Math.PI / 2;
ceilingHalo.position.y = SR_HEIGHT - 0.08;
lobbyStageGroup.add(ceilingHalo);

// 4 Angled Ceiling Spotlights aimed down at the turntable
[[-3.0, -3.0], [3.0, -3.0], [-3.0, 3.0], [3.0, 3.0]].forEach(([sx, sz]) => {
  const canGroup = new THREE.Group();
  canGroup.position.set(sx, SR_HEIGHT - 0.2, sz);
  canGroup.lookAt(0, 0.75, 0);
  const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.14, 0.32, 16), steelTrimMat);
  housing.rotation.x = Math.PI / 2;
  const lens = new THREE.Mesh(new THREE.CircleGeometry(0.105, 16), new THREE.MeshBasicMaterial({ color: 0xfff7dc }));
  lens.position.z = 0.165;
  canGroup.add(housing, lens);
  lobbyStageGroup.add(canGroup);
});

// Corner Prop 1: Spare Racing Tire Rack (-5.15, 0, -4.95)
const tireRackGroup = new THREE.Group();
tireRackGroup.position.set(-5.15, 0, -4.95);
tireRackGroup.rotation.y = Math.PI * 0.25;
[-0.95, 0.95].forEach((rx) => {
  const leg = new THREE.Mesh(new THREE.BoxGeometry(0.08, 1.55, 0.65), steelTrimMat);
  leg.position.set(rx, 0.775, 0);
  tireRackGroup.add(leg);
});
[0.52, 1.12].forEach((ry) => {
  [-0.22, 0.22].forEach((rz) => {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(1.98, 0.06, 0.06), steelMat);
    bar.position.set(0, ry, rz);
    tireRackGroup.add(bar);
  });
});
const slickMat = new THREE.MeshStandardMaterial({ color: 0x181b21, roughness: 0.78, metalness: 0.1 });
const alloyMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.25, metalness: 0.88 });
for (let t = 0; t < 4; t++) {
  const tx = -0.58 + t * 0.38;
  const tire = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.11, 12, 24), slickMat);
  tire.rotation.y = Math.PI / 2;
  tire.position.set(tx, 0.82, 0);
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.21, 0.16, 16), alloyMat);
  rim.rotation.z = Math.PI / 2;
  rim.position.set(tx, 0.82, 0);
  tireRackGroup.add(tire, rim);
}
lobbyStageGroup.add(tireRackGroup);

// Corner Prop 2: Digital Telemetry Display Board (4.85, 0, -4.95)
const telemetryGroup = new THREE.Group();
telemetryGroup.position.set(4.85, 0, -4.95);
telemetryGroup.rotation.y = -Math.PI * 0.25;
const kioskBase = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.12, 0.65), steelMat);
kioskBase.position.y = 0.06;
const kioskStand = new THREE.Mesh(new THREE.BoxGeometry(0.22, 1.35, 0.18), steelTrimMat);
kioskStand.position.y = 0.73;
const bezel = new THREE.Mesh(new THREE.BoxGeometry(2.15, 1.36, 0.1), steelMat);
bezel.position.set(0, 1.62, 0);
const screenMat = new THREE.MeshBasicMaterial({ map: createTelemetryBoardTexture() });
const screen = new THREE.Mesh(new THREE.PlaneGeometry(2.02, 1.24), screenMat);
screen.position.set(0, 1.62, 0.056);
telemetryGroup.add(kioskBase, kioskStand, bezel, screen);
lobbyStageGroup.add(telemetryGroup);

// Corner Prop 3: Rolling Motorsport Tool Cabinet (-5.1, 0, 4.7)
const toolCabGroup = new THREE.Group();
toolCabGroup.position.set(-5.1, 0, 4.7);
toolCabGroup.rotation.y = Math.PI * 0.75;
const cabBody = new THREE.Mesh(
  new THREE.BoxGeometry(1.32, 0.96, 0.62),
  new THREE.MeshStandardMaterial({ color: 0xb91c1c, roughness: 0.34, metalness: 0.55 })
);
cabBody.position.y = 0.56;
const cabTop = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.06, 0.66), steelMat);
cabTop.position.y = 1.07;
for (let d = 0; d < 5; d++) {
  const handle = new THREE.Mesh(new THREE.BoxGeometry(1.08, 0.035, 0.045), alloyMat);
  handle.position.set(0, 0.24 + d * 0.165, 0.325);
  toolCabGroup.add(handle);
}
[[-0.56, -0.22], [0.56, -0.22], [-0.56, 0.22], [0.56, 0.22]].forEach(([wx, wz]) => {
  const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.05, 12), slickMat);
  wheel.rotation.z = Math.PI / 2;
  wheel.position.set(wx, 0.06, wz);
  toolCabGroup.add(wheel);
});
toolCabGroup.add(cabBody, cabTop);
lobbyStageGroup.add(toolCabGroup);

// Corner Prop 4: Championship Trophy Pedestal (5.0, 0, 4.65)
const trophyGroup = new THREE.Group();
trophyGroup.position.set(5.0, 0, 4.65);
const pedCol = new THREE.Mesh(
  new THREE.CylinderGeometry(0.36, 0.42, 1.15, 8),
  new THREE.MeshStandardMaterial({ color: 0x1e2636, roughness: 0.25, metalness: 0.5 })
);
pedCol.position.y = 0.575;
const pedRing = new THREE.Mesh(new THREE.TorusGeometry(0.37, 0.02, 8, 24), podiumTopRingMat);
pedRing.rotation.x = Math.PI / 2;
pedRing.position.y = 1.15;
const goldMat = new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.18, metalness: 0.94, emissive: 0x92400e, emissiveIntensity: 0.22 });
const cupBase = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.17, 0.09, 16), steelMat);
cupBase.position.y = 1.195;
const cupStem = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.07, 0.22, 12), goldMat);
cupStem.position.y = 1.35;
const cupBowl = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.09, 0.28, 18), goldMat);
cupBowl.position.y = 1.56;
const cupHandleL = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.018, 8, 16, Math.PI), goldMat);
cupHandleL.rotation.z = Math.PI / 2;
cupHandleL.position.set(-0.17, 1.57, 0);
const cupHandleR = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.018, 8, 16, Math.PI), goldMat);
cupHandleR.rotation.z = -Math.PI / 2;
cupHandleR.position.set(0.17, 1.57, 0);
trophyGroup.add(pedCol, pedRing, cupBase, cupStem, cupBowl, cupHandleL, cupHandleR);
lobbyStageGroup.add(trophyGroup);

// Showroom Overhead Crisp Spotlights (high-contrast studio look on #121418 dark charcoal floor)
const lobbySpotLight = new THREE.SpotLight(0xfff5e6, 14, 26, Math.PI / 4.4, 0.42, 1.0);
lobbySpotLight.position.set(2.4, 5.15, 3.2);
lobbySpotLight.target.position.set(0, 0.78, 0);
lobbyStageGroup.add(lobbySpotLight, lobbySpotLight.target);

const lobbyKeySpotL = new THREE.SpotLight(0xeef6ff, 10, 26, Math.PI / 4.2, 0.45, 1.0);
lobbyKeySpotL.position.set(-2.6, 5.15, 2.2);
lobbyKeySpotL.target.position.set(0.1, 0.85, 0);
lobbyStageGroup.add(lobbyKeySpotL, lobbyKeySpotL.target);

const lobbyRimLight = new THREE.PointLight(0x00f5d4, 6.5, 18, 1.2);
lobbyRimLight.position.set(-3.4, 2.3, -3.1);
lobbyStageGroup.add(lobbyRimLight);

const lobbyFillLight = new THREE.PointLight(0xffd166, 4.5, 18, 1.2);
lobbyFillLight.position.set(3.6, 1.9, -3.2);
lobbyStageGroup.add(lobbyFillLight);

// =========================================================================
// 4. PROCEDURAL TEXTURES & 4-LANE HIGHWAY ENVIRONMENT
// =========================================================================
function createAsphaltTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;

  // Deep dark charcoal asphalt (#1b1d21)
  ctx.fillStyle = '#1b1d21';
  ctx.fillRect(0, 0, 512, 512);

  // Subtle worn tire tracks along the 4 lanes
  const laneUVX = [0.15, 0.38, 0.62, 0.85];
  laneUVX.forEach((lx) => {
    [-0.042, 0.042].forEach((offset) => {
      const cx = (lx + offset) * 512;
      const g = ctx.createLinearGradient(cx - 22, 0, cx + 22, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, 'rgba(8,10,12,0.48)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(cx - 22, 0, 44, 512);
    });
  });

  // Shoulder rumble darkening
  const shoulderL = ctx.createLinearGradient(0, 0, 32, 0);
  shoulderL.addColorStop(0, 'rgba(18,20,24,0.85)');
  shoulderL.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = shoulderL;
  ctx.fillRect(0, 0, 32, 512);
  const shoulderR = ctx.createLinearGradient(480, 0, 512, 0);
  shoulderR.addColorStop(0, 'rgba(0,0,0,0)');
  shoulderR.addColorStop(1, 'rgba(18,20,24,0.85)');
  ctx.fillStyle = shoulderR;
  ctx.fillRect(480, 0, 32, 512);

  // Fine mineral grain aggregate
  for (let i = 0; i < 26000; i++) {
    const x = Math.random() * 512;
    const y = Math.random() * 512;
    const shade = 16 + Math.floor(Math.random() * 34);
    ctx.fillStyle = `rgb(${shade},${shade + 1},${shade + 3})`;
    ctx.fillRect(x, y, i % 9 === 0 ? 3 : 2, 2);
  }

  // Subtle transverse seam
  ctx.strokeStyle = 'rgba(10, 11, 14, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(20, 224);
  ctx.lineTo(190, 226);
  ctx.lineTo(340, 222);
  ctx.lineTo(492, 225);
  ctx.stroke();

  const tex = setTexColorSpace(new THREE.CanvasTexture(c));
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 44);
  return tex;
}

function createAsphaltBumpTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 16000; i++) {
    const v = 90 + Math.floor(Math.random() * 76);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 44);
  return tex;
}

function createTerrainTexture(baseHex?: string, flecks?: string[]) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = baseHex || '#364429';
  ctx.fillRect(0, 0, 512, 512);
  const palette = flecks || ['rgba(42,62,32,0.6)', 'rgba(72,82,46,0.5)', 'rgba(84,72,52,0.45)'];
  for (let i = 0; i < 12000; i++) {
    const x = Math.random() * 512;
    const y = Math.random() * 512;
    ctx.fillStyle = palette[i % palette.length];
    ctx.fillRect(x, y, 4, 4);
  }
  const tex = setTexColorSpace(new THREE.CanvasTexture(c));
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(36, 40);
  return tex;
}

function createCityWindowTexture(accentHex: string) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  // Architectural glass curtain wall (no flat dotted toy boxes!)
  const bg = ctx.createLinearGradient(0, 0, 0, 512);
  bg.addColorStop(0.0, '#0a142a');
  bg.addColorStop(0.5, '#112142');
  bg.addColorStop(1.0, '#091124');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 256, 512);

  for (let y = 0; y < 512; y += 16) {
    ctx.fillStyle = '#070e1d';
    ctx.fillRect(0, y, 256, 4);
    const active = ((y / 16) * 11) % 4 !== 0;
    if (active) {
      const wg = ctx.createLinearGradient(0, y + 4, 256, y + 4);
      wg.addColorStop(0.0, 'rgba(30,58,118,0.28)');
      wg.addColorStop(0.5, (y / 16) % 3 === 0 ? 'rgba(255,208,0,0.48)' : 'rgba(103,232,249,0.44)');
      wg.addColorStop(1.0, 'rgba(15,23,42,0.22)');
      ctx.fillStyle = wg;
      ctx.fillRect(6, y + 4, 244, 10);
    }
  }
  for (let x = 0; x < 256; x += 32) {
    ctx.fillStyle = 'rgba(6, 10, 20, 0.72)';
    ctx.fillRect(x, 0, 3, 512);
  }
  // Crisp neon corner vertical trim bars & crown glow
  ctx.fillStyle = accentHex || '#00f5d4';
  ctx.fillRect(3, 0, 4, 512);
  ctx.fillRect(249, 0, 4, 512);
  ctx.fillRect(0, 4, 256, 5);
  const tex = setTexColorSpace(new THREE.CanvasTexture(c));
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function createBillboardTexture(text: string, bgHex: string, fgHex: string) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 192;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, 512, 192);
  ctx.strokeStyle = fgHex;
  ctx.lineWidth = 10;
  ctx.strokeRect(10, 10, 492, 172);
  ctx.fillStyle = fgHex;
  ctx.font = 'bold 54px "Chakra Petch", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 98);
  return setTexColorSpace(new THREE.CanvasTexture(c));
}

const finishBannerCanvas = document.createElement('canvas');
finishBannerCanvas.width = 1024;
finishBannerCanvas.height = 256;
let finishBannerTex: THREE.Texture | null = null;

function drawFinishBannerCanvas(labelText: string, accentHex?: string) {
  const ctx = finishBannerCanvas.getContext('2d')!;
  const sq = 32;
  for (let r = 0; r < 8; r++) {
    for (let col = 0; col < 32; col++) {
      ctx.fillStyle = (r + col) % 2 === 0 ? '#f8fafc' : '#0f172a';
      ctx.fillRect(col * sq, r * sq, sq, sq);
    }
  }
  ctx.fillStyle = 'rgba(11, 14, 22, 0.88)';
  ctx.fillRect(160, 44, 704, 168);
  ctx.strokeStyle = accentHex || '#f59e0b';
  ctx.lineWidth = 7;
  ctx.strokeRect(160, 44, 704, 168);
  ctx.fillStyle = accentHex || '#fbbf24';
  ctx.font = 'bold 58px "Chakra Petch", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(labelText, 512, 128);
  if (finishBannerTex) finishBannerTex.needsUpdate = true;
}

function createCheckerTexture(withLabel: boolean) {
  if (withLabel) {
    drawFinishBannerCanvas('FINISH · 3000M', '#fbbf24');
    finishBannerTex = setTexColorSpace(new THREE.CanvasTexture(finishBannerCanvas));
    return finishBannerTex;
  }
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const sq = 32;
  const rows = c.height / sq;
  const cols = c.width / sq;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      ctx.fillStyle = (r + col) % 2 === 0 ? '#f8fafc' : '#0f172a';
      ctx.fillRect(col * sq, r * sq, sq, sq);
    }
  }
  return setTexColorSpace(new THREE.CanvasTexture(c));
}

function createDistanceSignTexture(label: string) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#065f46';
  ctx.fillRect(0, 0, 256, 128);
  ctx.strokeStyle = '#ecfdf5';
  ctx.lineWidth = 8;
  ctx.strokeRect(10, 10, 236, 108);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 54px "Chakra Petch", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 128, 66);
  return setTexColorSpace(new THREE.CanvasTexture(c));
}

function createRadialShadowTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 10, 64, 64, 62);
  g.addColorStop(0, 'rgba(0, 0, 0, 0.68)');
  g.addColorStop(0.55, 'rgba(0, 0, 0, 0.3)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

const shadowTexture = createRadialShadowTexture();
const asphaltTex = createAsphaltTexture();
const asphaltBumpTex = createAsphaltBumpTexture();
const biomeTerrainTextures: Record<string, THREE.Texture> = {
  nature: createTerrainTexture('#2d5a27', ['rgba(27,94,32,0.65)', 'rgba(46,125,50,0.58)', 'rgba(85,107,47,0.45)']),
  city:   createTerrainTexture('#181d26', ['rgba(26,34,48,0.65)', 'rgba(18,22,30,0.72)', 'rgba(42,54,74,0.45)']),
  desert: createTerrainTexture('#e09f3e', ['rgba(224,159,62,0.65)', 'rgba(198,125,44,0.55)', 'rgba(242,193,102,0.5)']),
  snow:   createTerrainTexture('#eaf3fc', ['rgba(248,250,252,0.82)', 'rgba(203,221,240,0.55)', 'rgba(226,238,250,0.65)']),
};
const terrainTex = biomeTerrainTextures.nature;
const cityWinTexCyan = createCityWindowTexture('#00f5d4');
const cityWinTexMagenta = createCityWindowTexture('#ff007f');
const cityWinTexAmber = createCityWindowTexture('#ffd000');
const cityBillboards = [
  createBillboardTexture('ASPHALT SQUAD', '#0f172a', '#22d3ee'),
  createBillboardTexture('NITRO ZONE', '#1f102e', '#e879f9'),
  createBillboardTexture('PRO CIRCUIT', '#1c1507', '#fbbf24'),
  createBillboardTexture('APEX MOTORS', '#07221d', '#34d399'),
];

// Highway dynamic curve helper (smooth graceful sweeping bends; straightens near start & finish)
function getRoadCurveOffset(relZ: number, curveVal: number) {
  if (relZ >= 0) return 0;
  const d = Math.min(420, -relZ);
  return curveVal * d * d;
}
function getRoadCurveSlope(relZ: number, curveVal: number) {
  if (relZ >= 0) return 0;
  const d = Math.min(420, -relZ);
  return 2 * curveVal * d;
}

// Vibrant biome terrain ground plane extending cleanly to horizon
const terrainMat = new THREE.MeshStandardMaterial({
  map: terrainTex,
  color: 0xffffff,
  roughness: 0.94,
  metalness: 0.0,
});
const terrainPlane = new THREE.Mesh(
  new THREE.PlaneGeometry(1800, 1900),
  terrainMat
);
terrainPlane.rotation.x = -Math.PI / 2;
terrainPlane.position.set(0, -0.05, -700);
terrainPlane.receiveShadow = true;
highwayWorldGroup.add(terrainPlane);

// Subdivided Curved Highway Asphalt Ribbon extending clearly into far horizon
const ROAD_SEGS_Z = 104;
const ROAD_LEN = 1600;
const ROAD_CENTER_Z = -700;
const asphaltGeo = new THREE.PlaneGeometry(ROAD_HALF_WIDTH * 2 + 2.6, ROAD_LEN, 2, ROAD_SEGS_Z);
asphaltGeo.rotateX(-Math.PI / 2);
const asphaltBaseX = new Float32Array(asphaltGeo.attributes.position.count);
for (let i = 0; i < asphaltBaseX.length; i++) {
  asphaltBaseX[i] = asphaltGeo.attributes.position.getX(i);
}

const asphaltMat = new THREE.MeshStandardMaterial({
  map: asphaltTex,
  bumpMap: asphaltBumpTex,
  bumpScale: 0.025,
  normalScale: new THREE.Vector2(0.8, 0.8),
  color: 0xffffff,
  roughness: 0.82,
  metalness: 0.05,
});

// Cache Poly Haven 1K tiled asphalt color + normal maps ONCE at startup
// (probes exact double-extension .jpg.jpg present in public/textures/ plus clean .jpg fallback)
let realAsphaltColorTex: THREE.Texture | null = null;
let realAsphaltNormalTex: THREE.Texture | null = null;
const asphaltAniso = Math.min(renderer.capabilities.getMaxAnisotropy ? renderer.capabilities.getMaxAnisotropy() : 1, 8);
const ASPHALT_REPEAT_X = 2;
const ASPHALT_REPEAT_Y = 60;

function loadFirstExistingTex(
  loader: THREE.TextureLoader,
  urls: string[],
  isColor: boolean,
  onLoaded: (tex: THREE.Texture) => void
): void {
  const tryIdx = (idx: number) => {
    if (idx >= urls.length) return;
    fetch(urls[idx], { method: 'HEAD' })
      .then((res) => {
        if (!res.ok) {
          tryIdx(idx + 1);
          return;
        }
        loader.load(
          urls[idx],
          (tex) => {
            if (isColor) tex.colorSpace = THREE.SRGBColorSpace;
            tex.wrapS = THREE.RepeatWrapping;
            tex.wrapT = THREE.RepeatWrapping;
            tex.repeat.set(ASPHALT_REPEAT_X, ASPHALT_REPEAT_Y);
            tex.anisotropy = asphaltAniso;
            tex.needsUpdate = true;
            onLoaded(tex);
          },
          undefined,
          () => tryIdx(idx + 1)
        );
      })
      .catch(() => tryIdx(idx + 1));
  };
  tryIdx(0);
}

try {
  const texLoader = new THREE.TextureLoader();
  loadFirstExistingTex(
    texLoader,
    ['/textures/asphalt_color.jpg.jpg', '/textures/asphalt_color.jpg'],
    true,
    (tex) => {
      realAsphaltColorTex = tex;
      asphaltMat.map = tex;
      asphaltMat.color.setHex(0xffffff);
      asphaltMat.needsUpdate = true;
    }
  );
  loadFirstExistingTex(
    texLoader,
    ['/textures/asphalt_normal.jpg.jpg', '/textures/asphalt_normal.jpg'],
    false,
    (tex) => {
      realAsphaltNormalTex = tex;
      asphaltMat.normalMap = tex;
      asphaltMat.normalScale.set(0.8, 0.8);
      asphaltMat.bumpMap = null;
      asphaltMat.roughness = 0.82;
      asphaltMat.metalness = 0.05;
      asphaltMat.needsUpdate = true;
    }
  );
  // Load Poly Haven tiled ground textures (grass_color & sand_color) ONCE at startup
  loadFirstExistingTex(
    texLoader,
    ['/textures/grass_color.jpg.jpg', '/textures/grass_color.jpg'],
    true,
    (tex) => {
      tex.repeat.set(92, 96);
      biomeTerrainTextures.nature = tex;
      if (game.activeBiome === 'nature' || game.phase === 'lobby') {
        terrainMat.map = tex;
        terrainMat.needsUpdate = true;
      }
    }
  );
  loadFirstExistingTex(
    texLoader,
    ['/textures/sand_color.jpg.jpg', '/textures/sand_color.jpg'],
    true,
    (tex) => {
      tex.repeat.set(82, 86);
      biomeTerrainTextures.desert = tex;
      if (game.activeBiome === 'desert') {
        terrainMat.map = tex;
        terrainMat.needsUpdate = true;
      }
    }
  );
} catch {
  // Keep procedural asphalt texture fallback cleanly
}
const asphaltMesh = new THREE.Mesh(asphaltGeo, asphaltMat);
asphaltMesh.position.set(0, 0.0, ROAD_CENTER_Z);
asphaltMesh.receiveShadow = true;
highwayWorldGroup.add(asphaltMesh);

// Bright traffic yellow centre line (#ffd000) & crisp white edge shoulder lines following highway curve
const centerLineMat = new THREE.MeshBasicMaterial({
  color: 0xffd000,
  polygonOffset: true,
  polygonOffsetFactor: -1,
  polygonOffsetUnits: -1,
});
const edgeLineMat = new THREE.MeshBasicMaterial({
  color: 0xffd000,
  polygonOffset: true,
  polygonOffsetFactor: -1,
  polygonOffsetUnits: -1,
});
const edgeLinesData = [-7.35, -0.14, 0.14, 7.35].map((xPos, idx) => {
  const isCenter = idx === 1 || idx === 2;
  const geo = new THREE.PlaneGeometry(isCenter ? 0.14 : 0.20, ROAD_LEN, 1, ROAD_SEGS_Z);
  geo.rotateX(-Math.PI / 2);
  const baseX = new Float32Array(geo.attributes.position.count);
  for (let i = 0; i < baseX.length; i++) {
    baseX[i] = geo.attributes.position.getX(i) + xPos;
  }
  const line = new THREE.Mesh(geo, isCenter ? centerLineMat : edgeLineMat);
  line.position.set(0, 0.022, ROAD_CENTER_Z);
  highwayWorldGroup.add(line);
  return { geo, baseX };
});

// Gravel / dirt highway shoulders flanking both sides of asphalt (following curve cleanly!)
const shoulderMat = new THREE.MeshStandardMaterial({
  color: 0x5c5346,
  roughness: 0.96,
  metalness: 0.0,
});
const shoulderLinesData = [-10.2, 10.2].map((sx) => {
  const geo = new THREE.PlaneGeometry(3.6, ROAD_LEN, 1, ROAD_SEGS_Z);
  geo.rotateX(-Math.PI / 2);
  const baseX = new Float32Array(geo.attributes.position.count);
  for (let i = 0; i < baseX.length; i++) {
    baseX[i] = geo.attributes.position.getX(i) + sx;
  }
  const mesh = new THREE.Mesh(geo, shoulderMat);
  mesh.position.set(0, -0.015, ROAD_CENTER_Z);
  highwayWorldGroup.add(mesh);
  return { geo, baseX };
});

function updateCurvedRoadGeometry(curveVal: number) {
  const aPos = asphaltGeo.attributes.position;
  for (let i = 0; i < aPos.count; i++) {
    const worldZ = aPos.getZ(i) + ROAD_CENTER_Z;
    aPos.setX(i, asphaltBaseX[i] + getRoadCurveOffset(worldZ, curveVal));
  }
  aPos.needsUpdate = true;
  for (let s = 0; s < shoulderLinesData.length; s++) {
    const sd = shoulderLinesData[s];
    const sp = sd.geo.attributes.position;
    for (let i = 0; i < sp.count; i++) {
      const worldZ = sp.getZ(i) + ROAD_CENTER_Z;
      sp.setX(i, sd.baseX[i] + getRoadCurveOffset(worldZ, curveVal));
    }
    sp.needsUpdate = true;
  }
  for (let e = 0; e < edgeLinesData.length; e++) {
    const d = edgeLinesData[e];
    const pos = d.geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const worldZ = pos.getZ(i) + ROAD_CENTER_Z;
      pos.setX(i, d.baseX[i] + getRoadCurveOffset(worldZ, curveVal));
    }
    pos.needsUpdate = true;
  }
}

// Helper: rugged sculpted vertex-displaced 3D mountain geometry with rock/snow/sand vertex color gradient!
function createSculptedMountainGeo(
  radius: number,
  height: number,
  radialSegs: number,
  heightSegs: number,
  seed: number,
  bottomHex: number,
  midHex: number,
  topHex: number
): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(radius, height, radialSegs, heightSegs);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const cBot = new THREE.Color(bottomHex);
  const cMid = new THREE.Color(midHex);
  const cTop = new THREE.Color(topHex);
  const cOut = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const hNorm = THREE.MathUtils.clamp((y + height * 0.5) / height, 0, 1);

    // Deterministic rugged crag & ridge displacement (strongest along flanks, tapering at summit)
    const angle = Math.atan2(z, x);
    const ridge = Math.sin(angle * 3 + seed) * 0.22 + Math.cos(angle * 5 - seed * 1.3 + hNorm * 4.2) * 0.14;
    const flankScale = (1 - hNorm) * ridge + 1;
    const dy = (1 - Math.abs(hNorm - 0.5) * 2) * Math.sin(angle * 4 + seed * 0.7) * height * 0.08;
    pos.setXYZ(i, x * flankScale, y + dy, z * flankScale);

    // Smooth elevation color gradient (base -> mid slope -> peak crest)
    if (hNorm < 0.52) {
      cOut.copy(cBot).lerp(cMid, hNorm / 0.52);
    } else {
      cOut.copy(cMid).lerp(cTop, (hNorm - 0.52) / 0.48);
    }
    colors[i * 3] = cOut.r;
    colors[i * 3 + 1] = cOut.g;
    colors[i * 3 + 2] = cOut.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return geo;
}

// Distant layered green foothills + rugged sculpted earthy mountain peaks
const MOUNTAIN_CYCLE = 720;
const mountainChunks: any[] = [];
const mountainFoothillMat = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  vertexColors: true,
  roughness: 0.94,
  metalness: 0.0,
  flatShading: true,
});
const mountainPeakMat = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  vertexColors: true,
  roughness: 0.92,
  metalness: 0.02,
  flatShading: true,
});
(function buildDistantMountains() {
  const ROAD_CLEARANCE = 112; // Strict minimum distance from road center X to innermost edge
  const hillGeo = createSculptedMountainGeo(46, 44, 10, 4, 1.4, 0x1b4d20, 0x2e6f30, 0x4b7f38);
  const peakGeo = createSculptedMountainGeo(58, 96, 10, 5, 3.1, 0x3b4d36, 0x5c4a3e, 0x8d877f);
  const count = 26;
  const dummy = new THREE.Object3D();

  // InstancedMesh Distant Forest (160 pine trees in ONLY 2 draw calls!)
  const fTrunkGeo = new THREE.CylinderGeometry(0.45, 0.72, 6.5, 6);
  const fCrownGeo = new THREE.ConeGeometry(3.4, 12.5, 7);
  const fTrunkMat = new THREE.MeshStandardMaterial({ color: 0x4a3222, roughness: 0.95 });
  const fCrownMat = new THREE.MeshStandardMaterial({ color: 0x1e5624, roughness: 0.88, flatShading: true });

  for (let c = 0; c < 2; c++) {
    const hills = new THREE.InstancedMesh(hillGeo, mountainFoothillMat, count);
    const peaks = new THREE.InstancedMesh(peakGeo, mountainPeakMat, count);
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const baseZ = -Math.floor(i / 2) * (MOUNTAIN_CYCLE / 13);

      // Sculpted forest-green foothills safely beyond clearance
      const hsx = 0.88 + ((i * 17) % 10) * 0.12;
      const hsy = 0.76 + ((i * 13) % 8) * 0.14;
      const hHalf = 46 * hsx * 1.25;
      const hx = side * (ROAD_CLEARANCE + hHalf + ((i * 29) % 44));
      dummy.position.set(hx, 16 * hsy - 2, baseZ);
      dummy.rotation.y = (i * 0.9) % Math.PI;
      dummy.scale.set(hsx, hsy, hsx * 1.25);
      dummy.updateMatrix();
      hills.setMatrixAt(i, dummy.matrix);

      // Sculpted rocky alpine peaks well behind foothills
      const psx = 0.95 + ((i * 19) % 10) * 0.14;
      const psy = 0.78 + ((i * 23) % 10) * 0.18;
      const pHalf = 58 * psx * 1.3;
      const px = side * (ROAD_CLEARANCE + 58 + pHalf + ((i * 43) % 70));
      dummy.position.set(px, 34 * psy - 2, baseZ - 14);
      dummy.rotation.y = (i * 1.35) % Math.PI;
      dummy.scale.set(psx, psy, psx * 1.3);
      dummy.updateMatrix();
      peaks.setMatrixAt(i, dummy.matrix);
    }

    // 80 distant instanced pines per chunk (160 total, 2 draw calls per chunk, ZERO shadows!)
    const forestCount = 80;
    const trunks = new THREE.InstancedMesh(fTrunkGeo, fTrunkMat, forestCount);
    const crowns = new THREE.InstancedMesh(fCrownGeo, fCrownMat, forestCount);
    for (let f = 0; f < forestCount; f++) {
      const side = f % 2 === 0 ? -1 : 1;
      const fx = side * (32 + ((f * 37) % 68));
      const fz = -((f * 9.1) % MOUNTAIN_CYCLE);
      const fs = 0.75 + ((f * 13) % 7) * 0.11;
      dummy.rotation.set(0, (f * 1.7) % Math.PI, 0);
      dummy.position.set(fx, 3.0 * fs, fz);
      dummy.scale.set(fs, fs, fs);
      dummy.updateMatrix();
      trunks.setMatrixAt(f, dummy.matrix);
      dummy.position.set(fx, 10.6 * fs, fz);
      dummy.updateMatrix();
      crowns.setMatrixAt(f, dummy.matrix);
    }

    [hills, peaks, trunks, crowns].forEach((chunk) => {
      chunk.castShadow = false;
      chunk.receiveShadow = false;
      chunk.instanceMatrix.needsUpdate = true;
      chunk.computeBoundingSphere();
      chunk.position.z = 40 - c * MOUNTAIN_CYCLE;
      highwayWorldGroup.add(chunk);
    });
    mountainChunks.push({ hills, peaks, trunks, crowns, idx: c });
  }
})();

// Biome 2-4 Distant Horizon Backdrops (City Layered Skyscrapers, Desert Golden Dunes & Mesas, Snow Slate Peaks)
const citySkylineChunks: any[] = [];
const desertChunks: any[] = [];
const snowMountainChunks: any[] = [];

(function buildBiomeBackdrops() {
  const ROAD_CLEARANCE = 112; // Strict road clearance beyond guardrails/lanes on ALL maps
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();

  // CITY: Layered architectural skyscrapers with glowing neon accents (cyan, magenta, gold)
  const cityTowerGeo = new THREE.BoxGeometry(16, 1, 16);
  const cityTowerMatCyan = new THREE.MeshStandardMaterial({
    map: cityWinTexCyan,
    emissive: 0x00f5d4,
    emissiveMap: cityWinTexCyan,
    emissiveIntensity: 0.32,
    roughness: 0.3,
    metalness: 0.65,
  });
  const cityTowerMatMagenta = new THREE.MeshStandardMaterial({
    map: cityWinTexMagenta,
    emissive: 0xff007f,
    emissiveMap: cityWinTexMagenta,
    emissiveIntensity: 0.28,
    roughness: 0.32,
    metalness: 0.62,
  });
  const cityTowerMatGold = new THREE.MeshStandardMaterial({
    map: cityWinTexAmber,
    emissive: 0xffd000,
    emissiveMap: cityWinTexAmber,
    emissiveIntensity: 0.28,
    roughness: 0.28,
    metalness: 0.68,
  });
  const cityCrownGeo = new THREE.BoxGeometry(17.5, 1.4, 17.5);
  for (let c = 0; c < 2; c++) {
    const count = 28;
    const towersA = new THREE.InstancedMesh(cityTowerGeo, cityTowerMatCyan, count);
    const towersB = new THREE.InstancedMesh(cityTowerGeo, c % 2 === 0 ? cityTowerMatMagenta : cityTowerMatGold, count);
    const crownsA = new THREE.InstancedMesh(cityCrownGeo, new THREE.MeshBasicMaterial({ color: 0x00f5d4 }), count);
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const baseZ = -Math.floor(i / 2) * (MOUNTAIN_CYCLE / 14);
      const hA = 42 + ((i * 19) % 72);
      const wA = 0.9 + ((i * 7) % 6) * 0.24;
      const dA = 0.9 + ((i * 11) % 5) * 0.22;
      const halfA = 12 * wA;
      const ax = side * (ROAD_CLEARANCE + halfA + ((i * 17) % 52));
      dummy.position.set(ax, hA / 2, baseZ);
      dummy.rotation.y = 0;
      dummy.scale.set(wA, hA, dA);
      dummy.updateMatrix();
      towersA.setMatrixAt(i, dummy.matrix);

      dummy.position.set(ax, hA + 0.7, baseZ);
      dummy.scale.set(wA * 0.96, 1, dA * 0.96);
      dummy.updateMatrix();
      crownsA.setMatrixAt(i, dummy.matrix);

      const hB = 36 + ((i * 23) % 86);
      const wB = 1.05 + ((i * 5) % 6) * 0.26;
      const halfB = 12 * wB;
      dummy.position.set(side * (ROAD_CLEARANCE + 48 + halfB + ((i * 29) % 64)), hB / 2, baseZ - 18);
      dummy.scale.set(wB, hB, 1.0 + ((i * 13) % 5) * 0.24);
      dummy.updateMatrix();
      towersB.setMatrixAt(i, dummy.matrix);
    }
    [towersA, towersB, crownsA].forEach((mesh) => {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.visible = false;
      mesh.position.z = 40 - c * MOUNTAIN_CYCLE;
      highwayWorldGroup.add(mesh);
    });
    citySkylineChunks.push({ a: towersA, b: towersB, c: crownsA });
  }

  // DESERT: Sculpted golden sand dunes & terracotta red-brown mesas (strictly outside clearance!)
  const duneGeo = createSculptedMountainGeo(36, 20, 10, 3, 2.2, 0xc88232, 0xe09f3e, 0xf2c26b);
  const mesaGeo = createSculptedMountainGeo(40, 48, 8, 4, 4.7, 0x6e2020, 0x9e2a2b, 0xc95d3e);
  const duneMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.94, flatShading: true });
  const mesaMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.92, metalness: 0.02, flatShading: true });
  for (let c = 0; c < 2; c++) {
    const count = 24;
    const dunes = new THREE.InstancedMesh(duneGeo, duneMat, count);
    const mesas = new THREE.InstancedMesh(mesaGeo, mesaMat, count);
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const baseZ = -Math.floor(i / 2) * (MOUNTAIN_CYCLE / 12);
      const sx = 0.85 + ((i * 11) % 7) * 0.11;
      const sy = 0.55 + ((i * 7) % 6) * 0.12;
      const duneMaxRadius = 36 * sx * 1.38;
      const duneX = side * (ROAD_CLEARANCE + duneMaxRadius + ((i * 23) % 44));
      dummy.position.set(duneX, 4.0 * sy - 2, baseZ);
      dummy.rotation.y = (i * 0.6) % Math.PI;
      dummy.scale.set(sx, sy, sx * 1.38);
      dummy.updateMatrix();
      dunes.setMatrixAt(i, dummy.matrix);

      const msx = 0.82 + ((i * 13) % 7) * 0.16;
      const msy = 0.76 + ((i * 17) % 8) * 0.18;
      const mesaMaxRadius = 40 * msx * 1.15;
      const mesaX = side * (ROAD_CLEARANCE + 56 + mesaMaxRadius + ((i * 37) % 66));
      dummy.position.set(mesaX, 20 * msy - 2, baseZ - 14);
      dummy.rotation.y = (i * 1.1) % Math.PI;
      dummy.scale.set(msx, msy, msx * 1.15);
      dummy.updateMatrix();
      mesas.setMatrixAt(i, dummy.matrix);
    }
    [dunes, mesas].forEach((mesh) => {
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.visible = false;
      mesh.position.z = 40 - c * MOUNTAIN_CYCLE;
      highwayWorldGroup.add(mesh);
    });
    desertChunks.push({ a: dunes, b: mesas });
  }

  // SNOW: Sculpted slate-blue alpine peaks blending smoothly into pure white snow crests!
  const sPeakGeo = createSculptedMountainGeo(52, 92, 10, 5, 5.4, 0x263244, 0x475569, 0xf8fafc);
  const sBaseMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.78, metalness: 0.04, flatShading: true });
  for (let c = 0; c < 2; c++) {
    const count = 26;
    const bases = new THREE.InstancedMesh(sPeakGeo, sBaseMat, count);
    const caps = new THREE.Group();
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const baseZ = -Math.floor(i / 2) * (MOUNTAIN_CYCLE / 13);
      const sx = 0.88 + ((i * 19) % 8) * 0.14;
      const sy = 0.78 + ((i * 23) % 10) * 0.18;
      const peakMaxRadius = 52 * sx * 1.22;
      const px = side * (ROAD_CLEARANCE + 18 + peakMaxRadius + ((i * 31) % 72));
      dummy.position.set(px, 34 * sy - 2, baseZ);
      dummy.rotation.y = (i * 1.2) % Math.PI;
      dummy.scale.set(sx, sy, sx * 1.22);
      dummy.updateMatrix();
      bases.setMatrixAt(i, dummy.matrix);
    }
    bases.castShadow = false;
    bases.receiveShadow = false;
    bases.instanceMatrix.needsUpdate = true;
    bases.computeBoundingSphere();
    bases.visible = false;
    bases.position.z = 40 - c * MOUNTAIN_CYCLE;
    caps.visible = false;
    highwayWorldGroup.add(bases, caps);
    snowMountainChunks.push({ a: bases, b: caps });
  }
})();

// Rich forest green pine trees (#1b5e20, #2e7d32) with brown trunks
const treeTrunkMat = new THREE.MeshStandardMaterial({ color: 0x5d4037, roughness: 0.92 });
const pineLeafMatA = new THREE.MeshStandardMaterial({ color: 0x1b5e20, roughness: 0.85 });
const pineLeafMatB = new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.85 });
const oakLeafMatA = new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.85 });
const oakLeafMatB = new THREE.MeshStandardMaterial({ color: 0x388e3c, roughness: 0.84 });
const pineTrunkGeo = new THREE.CylinderGeometry(0.18, 0.28, 2.2, 7);
const pineCone1Geo = new THREE.ConeGeometry(1.75, 3.2, 7);
const pineCone2Geo = new THREE.ConeGeometry(1.32, 2.7, 7);
const pineCone3Geo = new THREE.ConeGeometry(0.88, 2.1, 7);
const oakTrunkGeo = new THREE.CylinderGeometry(0.24, 0.36, 2.6, 7);
const oakCrownGeo = new THREE.DodecahedronGeometry(1.65, 0);

function createRoadsideTree(isPine: boolean, scale: number) {
  const g = new THREE.Group();
  if (isPine) {
    const trunk = new THREE.Mesh(pineTrunkGeo, treeTrunkMat);
    trunk.position.y = 1.1;
    trunk.castShadow = true;
    const c1 = new THREE.Mesh(pineCone1Geo, pineLeafMatA);
    c1.position.y = 2.9;
    c1.castShadow = true;
    const c2 = new THREE.Mesh(pineCone2Geo, pineLeafMatB);
    c2.position.y = 4.4;
    c2.castShadow = true;
    const c3 = new THREE.Mesh(pineCone3Geo, pineLeafMatA);
    c3.position.y = 5.7;
    g.add(trunk, c1, c2, c3);
  } else {
    const trunk = new THREE.Mesh(oakTrunkGeo, treeTrunkMat);
    trunk.position.y = 1.3;
    trunk.castShadow = true;
    const main = new THREE.Mesh(oakCrownGeo, oakLeafMatA);
    main.position.set(0, 3.5, 0);
    main.scale.set(1.15, 0.92, 1.05);
    main.castShadow = true;
    const sideA = new THREE.Mesh(oakCrownGeo, oakLeafMatB);
    sideA.position.set(0.95, 3.1, 0.45);
    sideA.scale.set(0.65, 0.58, 0.65);
    const sideB = new THREE.Mesh(oakCrownGeo, oakLeafMatB);
    sideB.position.set(-0.9, 3.0, -0.35);
    sideB.scale.set(0.62, 0.56, 0.62);
    g.add(trunk, main, sideA, sideB);
  }
  g.scale.setScalar(scale);
  return g;
}

// Bright desert green cacti (#386641) & dark-green snow-dusted pines (#14532d / #f8fafc)
const cactusMat = new THREE.MeshStandardMaterial({ color: 0x386641, roughness: 0.86 });
const cactusTrunkGeo = new THREE.CylinderGeometry(0.28, 0.34, 3.6, 8);
const cactusArmGeo = new THREE.CylinderGeometry(0.18, 0.21, 1.3, 7);
const frostedLeafMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.72 });
const frostedPineMat = new THREE.MeshStandardMaterial({ color: 0x14532d, roughness: 0.86 });
const snowBankGeo = new THREE.BoxGeometry(2.6, 0.65, SEGMENT_LEN + 0.5);
const snowBankMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.68, metalness: 0.04 });
const cityNearMatA = new THREE.MeshStandardMaterial({
  map: cityWinTexCyan,
  emissive: 0x00f5d4,
  emissiveMap: cityWinTexCyan,
  emissiveIntensity: 0.28,
  roughness: 0.32,
  metalness: 0.62,
});
const cityNearMatB = new THREE.MeshStandardMaterial({
  map: cityWinTexMagenta,
  emissive: 0xff007f,
  emissiveMap: cityWinTexMagenta,
  emissiveIntensity: 0.24,
  roughness: 0.34,
  metalness: 0.6,
});
const cityNearMatC = new THREE.MeshStandardMaterial({
  map: cityWinTexAmber,
  emissive: 0xffd000,
  emissiveMap: cityWinTexAmber,
  emissiveIntensity: 0.24,
  roughness: 0.3,
  metalness: 0.64,
});

function createDesertCactus(scale: number) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(cactusTrunkGeo, cactusMat);
  body.position.y = 1.8;
  body.castShadow = true;
  const armL = new THREE.Mesh(cactusArmGeo, cactusMat);
  armL.position.set(-0.56, 2.15, 0);
  armL.rotation.z = 0.55;
  const armLUp = new THREE.Mesh(cactusArmGeo, cactusMat);
  armLUp.position.set(-0.92, 2.75, 0);
  armLUp.scale.set(0.9, 0.82, 0.9);
  const armR = new THREE.Mesh(cactusArmGeo, cactusMat);
  armR.position.set(0.56, 1.85, 0);
  armR.rotation.z = -0.52;
  const armRUp = new THREE.Mesh(cactusArmGeo, cactusMat);
  armRUp.position.set(0.9, 2.4, 0);
  armRUp.scale.set(0.9, 0.78, 0.9);
  g.add(body, armL, armLUp, armR, armRUp);
  g.scale.setScalar(scale);
  return g;
}

function createFrostedPine(scale: number) {
  const g = new THREE.Group();
  const trunk = new THREE.Mesh(pineTrunkGeo, treeTrunkMat);
  trunk.position.y = 1.1;
  trunk.castShadow = true;
  const c1 = new THREE.Mesh(pineCone1Geo, frostedPineMat);
  c1.position.y = 2.9;
  c1.castShadow = true;
  const c2 = new THREE.Mesh(pineCone2Geo, frostedLeafMat);
  c2.position.y = 4.2;
  c2.scale.set(0.96, 0.7, 0.96);
  const c3 = new THREE.Mesh(pineCone3Geo, frostedLeafMat);
  c3.position.y = 5.45;
  g.add(trunk, c1, c2, c3);
  g.scale.setScalar(scale);
  return g;
}

function createCitySideBlock(segIdx: number, side: number) {
  const g = new THREE.Group();
  const mats = [cityNearMatA, cityNearMatB, cityNearMatC];
  const neons = [0x00f5d4, 0xff007f, 0xffd000];
  const m1 = mats[segIdx % 3];
  const m2 = mats[(segIdx + 1) % 3];
  const n1 = neons[segIdx % 3];
  const n2 = neons[(segIdx + 1) % 3];
  const h1 = 22 + ((segIdx * 13 + (side > 0 ? 7 : 3)) % 28);
  const h2 = 18 + ((segIdx * 17 + (side > 0 ? 5 : 11)) % 22);

  // Layered architectural skyscraper 1 (strictly outside ±22m clearance)
  const b1 = new THREE.Mesh(new THREE.BoxGeometry(11, h1, 14), m1);
  b1.position.set(side * 25.5, h1 / 2, -10);
  b1.castShadow = true;
  const b1Top = new THREE.Mesh(new THREE.BoxGeometry(7.6, h1 * 0.34, 9.6), m1);
  b1Top.position.set(side * 25.5, h1 + h1 * 0.15, -10);
  const b1Crown = new THREE.Mesh(new THREE.BoxGeometry(8.0, 0.35, 10.0), new THREE.MeshBasicMaterial({ color: n1 }));
  b1Crown.position.set(side * 25.5, h1 + h1 * 0.32, -10);
  g.add(b1, b1Top, b1Crown);

  // Layered architectural skyscraper 2
  const b2 = new THREE.Mesh(new THREE.BoxGeometry(10, h2, 13), m2);
  b2.position.set(side * 25.0, h2 / 2, 10);
  b2.castShadow = true;
  const b2Top = new THREE.Mesh(new THREE.BoxGeometry(7.0, h2 * 0.28, 9.0), m2);
  b2Top.position.set(side * 25.0, h2 + h2 * 0.12, 10);
  const b2Crown = new THREE.Mesh(new THREE.BoxGeometry(7.4, 0.32, 9.4), new THREE.MeshBasicMaterial({ color: n2 }));
  b2Crown.position.set(side * 25.0, h2 + h2 * 0.26, 10);
  g.add(b2, b2Top, b2Crown);

  // Glowing neon billboard facing the highway (outside guardrails & poles)
  if (segIdx % 2 === 0) {
    const bbTex = cityBillboards[(segIdx + (side > 0 ? 1 : 0)) % cityBillboards.length];
    const bb = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 3.8, 10.5),
      new THREE.MeshBasicMaterial({ map: bbTex })
    );
    bb.position.set(side * 16.5, 8.2, -10);
    g.add(bb);
  }
  return g;
}

// Modular highway segment pool (crisp #ffffff dashed lines, guardrails, streetlights, biome props)
const highwaySegments: THREE.Group[] = [];
const dashMat = new THREE.MeshBasicMaterial({
  color: 0xffffff,
  polygonOffset: true,
  polygonOffsetFactor: -1,
  polygonOffsetUnits: -1,
});
const railMetalMat = new THREE.MeshStandardMaterial({ color: 0xa1abbb, roughness: 0.40, metalness: 0.80 });
const postMetalMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.65, metalness: 0.6 });
const reflectorMat = new THREE.MeshStandardMaterial({ color: 0xff6b2b, emissive: 0xff4500, emissiveIntensity: 0.9, roughness: 0.25 });
const poleMat = new THREE.MeshStandardMaterial({ color: 0x525d6e, roughness: 0.45, metalness: 0.78 });
const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffe4b3 });
const groundGlowMat = new THREE.MeshBasicMaterial({
  color: 0xffc06a,
  transparent: true,
  opacity: 0.14,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
const wetStreakMat = new THREE.MeshBasicMaterial({
  color: 0xbae6fd,
  transparent: true,
  opacity: 0.0,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});

const dashGeo = new THREE.PlaneGeometry(0.16, 4.2);
const railBeamGeo = new THREE.BoxGeometry(0.14, 0.34, SEGMENT_LEN + 0.6);
const railPostGeo = new THREE.BoxGeometry(0.14, 0.82, 0.14);
const reflectorGeo = new THREE.BoxGeometry(0.06, 0.14, 0.18);
const poleGeo = new THREE.CylinderGeometry(0.1, 0.15, 7.6, 8);
const armGeo = new THREE.BoxGeometry(2.8, 0.12, 0.14);
const lampHeadGeo = new THREE.BoxGeometry(0.75, 0.14, 0.36);
const lampBulbGeo = new THREE.PlaneGeometry(0.62, 0.28);
const glowPoolGeo = new THREE.CircleGeometry(5.6, 16);
const wetStreakGeo = new THREE.PlaneGeometry(1.1, 9.5);
const lampHalos: THREE.Sprite[] = [];

for (let i = 0; i < SEGMENT_COUNT; i++) {
  const seg = new THREE.Group();

  // Crisp white dashed lane dividers separating left & right lanes (centre x=0 has bright #ffd000 double line)
  for (let d = 0; d < 3; d++) {
    const dz = -SEGMENT_LEN / 2 + 7.5 + d * 15;
    [-3.6, 3.6].forEach((lx) => {
      const dash = new THREE.Mesh(dashGeo, dashMat);
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(lx, 0.022, dz);
      seg.add(dash);
    });
  }

  // Side W-beam guardrails + posts + reflective tabs
  [-8.8, 8.8].forEach((gx) => {
    const beam = new THREE.Mesh(railBeamGeo, railMetalMat);
    beam.position.set(gx, 0.62, 0);
    beam.castShadow = true;
    seg.add(beam);

    for (let p = 0; p < 5; p++) {
      const pz = -SEGMENT_LEN / 2 + 4.5 + p * 9;
      const post = new THREE.Mesh(railPostGeo, postMetalMat);
      post.position.set(gx + (gx > 0 ? 0.12 : -0.12), 0.41, pz);
      post.castShadow = true;
      seg.add(post);

      if (p % 2 === 0) {
        const refl = new THREE.Mesh(reflectorGeo, reflectorMat);
        refl.position.set(gx + (gx > 0 ? -0.09 : 0.09), 0.64, pz);
        seg.add(refl);
      }
    }
  });

  // Streetlights on both sides + additive bloom halos + wet road streaks
  [-9.5, 9.5].forEach((sx) => {
    const dir = sx < 0 ? 1 : -1;
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.set(sx, 3.8, 0);
    pole.castShadow = true;
    seg.add(pole);

    const arm = new THREE.Mesh(armGeo, poleMat);
    arm.position.set(sx + dir * 1.35, 7.5, 0);
    arm.rotation.z = dir * 0.12;
    seg.add(arm);

    const head = new THREE.Mesh(lampHeadGeo, poleMat);
    head.position.set(sx + dir * 2.65, 7.62, 0);
    seg.add(head);

    const bulb = new THREE.Mesh(lampBulbGeo, bulbMat);
    bulb.rotation.x = Math.PI / 2;
    bulb.position.set(sx + dir * 2.65, 7.53, 0);
    seg.add(bulb);

    const halo = makeGlowSprite(glowWarmTex, 0xffd27a, 0.35);
    halo.scale.set(4.8, 4.8, 1);
    halo.position.set(sx + dir * 2.65, 7.38, 0);
    seg.add(halo);
    lampHalos.push(halo);

    const pool = new THREE.Mesh(glowPoolGeo, groundGlowMat);
    pool.rotation.x = -Math.PI / 2;
    pool.position.set(sx + dir * 2.65, 0.025, 0);
    seg.add(pool);

    // Wet asphalt vertical reflection shimmer streak (visible in Stormy Rain / Night)
    const wetStreak = new THREE.Mesh(wetStreakGeo, wetStreakMat);
    wetStreak.rotation.x = -Math.PI / 2;
    wetStreak.position.set(sx + dir * 2.9, 0.028, 3.0);
    seg.add(wetStreak);
  });

  // Biome-specific roadside prop containers
  const natureProps = new THREE.Group();
  const cityProps = new THREE.Group();
  const desertProps = new THREE.Group();
  const snowProps = new THREE.Group();

  // NATURE: Pine & oak trees flanking both sides
  for (let t = 0; t < 4; t++) {
    const side = t % 2 === 0 ? -1 : 1;
    const tx = side * (13.2 + ((i * 7 + t * 5) % 14));
    const tz = -SEGMENT_LEN / 2 + 6 + t * 10.5 + ((i * 3) % 4);
    const isPine = (i + t) % 2 === 0;
    const treeScale = 0.85 + (((i * 11 + t * 7) % 10) * 0.055);
    const tree = createRoadsideTree(isPine, treeScale);
    tree.position.set(tx, 0, tz);
    tree.rotation.y = (i * 1.4 + t * 0.8) % (Math.PI * 2);
    natureProps.add(tree);
  }

  // CITY: Urban buildings & neon billboards along both flanks
  cityProps.add(createCitySideBlock(i, -1));
  cityProps.add(createCitySideBlock(i, 1));
  cityProps.visible = false;

  // DESERT: Saguaro cacti flanking both shoulders
  for (let t = 0; t < 4; t++) {
    const side = t % 2 === 0 ? -1 : 1;
    const cx = side * (12.8 + ((i * 9 + t * 6) % 16));
    const cz = -SEGMENT_LEN / 2 + 5 + t * 11;
    const cactus = createDesertCactus(0.85 + ((i + t) % 4) * 0.22);
    cactus.position.set(cx, 0, cz);
    cactus.rotation.y = (i * 1.1 + t * 0.9) % Math.PI;
    desertProps.add(cactus);
  }
  desertProps.visible = false;

  // SNOW: Frosted pine trees & icy roadside shoulder snowbanks
  [-10.4, 10.4].forEach((bx) => {
    const bank = new THREE.Mesh(snowBankGeo, snowBankMat);
    bank.position.set(bx, 0.25, 0);
    bank.receiveShadow = true;
    snowProps.add(bank);
  });
  for (let t = 0; t < 4; t++) {
    const side = t % 2 === 0 ? -1 : 1;
    const tx = side * (13.6 + ((i * 7 + t * 5) % 13));
    const tz = -SEGMENT_LEN / 2 + 6 + t * 10.5 + ((i * 3) % 4);
    const fPine = createFrostedPine(0.88 + (((i * 11 + t * 7) % 10) * 0.05));
    fPine.position.set(tx, 0, tz);
    fPine.rotation.y = (i * 1.4 + t * 0.8) % (Math.PI * 2);
    snowProps.add(fPine);
  }
  snowProps.visible = false;

  seg.add(natureProps, cityProps, desertProps, snowProps);
  seg.userData.biomeProps = {
    nature: natureProps,
    city: cityProps,
    desert: desertProps,
    snow: snowProps,
  };

  seg.position.z = 25 - i * SEGMENT_LEN;
  highwayWorldGroup.add(seg);
  highwaySegments.push(seg);
}

// Occasional Highway Tunnels with warm overhead strip lights (strictly outside ±10.6m road/guardrails)
const TUNNEL_SEG_LEN = 36;
const TUNNEL_SEGS_PER = 3;
const TUNNEL_SPAN = TUNNEL_SEG_LEN * TUNNEL_SEGS_PER;
const TUNNEL_LOCATIONS = [780, 1920, 3080, 4220];
const tunnelSegs: THREE.Group[] = [];
(function buildHighwayTunnels() {
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x262c36, roughness: 0.88, metalness: 0.1 });
  const archMat = new THREE.MeshStandardMaterial({ color: 0x1e242e, roughness: 0.86, metalness: 0.15, side: THREE.DoubleSide });
  const portalMat = new THREE.MeshStandardMaterial({ color: 0x3b4454, roughness: 0.78, metalness: 0.2 });
  const warmStripMat = new THREE.MeshBasicMaterial({ color: 0xffd27a });
  const chevronMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });

  const wallGeo = new THREE.BoxGeometry(1.1, 6.2, TUNNEL_SEG_LEN + 0.6);
  const roofGeo = new THREE.BoxGeometry(23.4, 0.9, TUNNEL_SEG_LEN + 0.6);
  const lightStripGeo = new THREE.BoxGeometry(3.2, 0.12, 0.55);
  const portalSideGeo = new THREE.BoxGeometry(1.6, 8.6, 1.4);
  const portalTopGeo = new THREE.BoxGeometry(24.8, 1.8, 1.6);
  const chevGeo = new THREE.BoxGeometry(0.1, 0.45, 1.2);

  TUNNEL_LOCATIONS.forEach((tunnelStart) => {
    for (let s = 0; s < TUNNEL_SEGS_PER; s++) {
      const g = new THREE.Group();
      // Left & right retaining walls safely outside guardrails (±8.8m) & streetlights (±9.5m)
      [-11.1, 11.1].forEach((wx) => {
        const w = new THREE.Mesh(wallGeo, wallMat);
        w.position.set(wx, 3.1, 0);
        g.add(w);
        // Reflective amber safety markers along lower inner wall
        for (let c = -1; c <= 1; c++) {
          const ch = new THREE.Mesh(chevGeo, chevronMat);
          ch.position.set(wx > 0 ? wx - 0.58 : wx + 0.58, 1.45, c * 11);
          g.add(ch);
        }
      });

      // Concrete tunnel ceiling deck
      const roof = new THREE.Mesh(roofGeo, roofMatOrArch());
      roof.position.set(0, 6.65, 0);
      g.add(roof);

      // Subtle sloped upper arch haunches
      [-9.8, 9.8].forEach((hx) => {
        const haunch = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.7, TUNNEL_SEG_LEN + 0.6), archMat);
        haunch.position.set(hx, 6.0, 0);
        haunch.rotation.z = hx > 0 ? -0.45 : 0.45;
        g.add(haunch);
      });

      // Warm overhead tunnel lights + soft glow halos
      [-12, 0, 12].forEach((lz) => {
        const bar = new THREE.Mesh(lightStripGeo, warmStripMat);
        bar.position.set(0, 6.14, lz);
        g.add(bar);
        const halo = makeGlowSprite(glowWarmTex, 0xffcc66, 0.48);
        halo.scale.set(9.5, 4.4, 1);
        halo.position.set(0, 5.75, lz);
        g.add(halo);
      });

      // Entrance & Exit architectural portals
      if (s === 0 || s === TUNNEL_SEGS_PER - 1) {
        const pz = s === 0 ? TUNNEL_SEG_LEN * 0.5 : -TUNNEL_SEG_LEN * 0.5;
        [-11.2, 11.2].forEach((px) => {
          const pSide = new THREE.Mesh(portalSideGeo, portalMat);
          pSide.position.set(px, 4.3, pz);
          g.add(pSide);
        });
        const pTop = new THREE.Mesh(portalTopGeo, portalMat);
        pTop.position.set(0, 7.6, pz);
        g.add(pTop);
      }

      g.visible = false;
      g.userData.worldDist = tunnelStart + s * TUNNEL_SEG_LEN;
      highwayWorldGroup.add(g);
      tunnelSegs.push(g);
    }
  });
  function roofMatOrArch() { return archMat; }
})();

// Distance Markers every 500m up to 4500m (supports up to 5000m scaled & Room Match laps)
const distanceMarkers: THREE.Group[] = [];
[500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500].forEach((dist) => {
  const marker = new THREE.Group();
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.08, 0.1, 3.6, 8),
    poleMat
  );
  pole.position.set(10.6, 1.8, 0);
  pole.castShadow = true;
  const board = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 1.3, 0.14),
    new THREE.MeshStandardMaterial({ map: createDistanceSignTexture(dist + 'm'), roughness: 0.4 })
  );
  board.position.set(10.6, 3.7, 0);
  board.castShadow = true;
  marker.add(pole, board);
  marker.userData.worldDist = dist;
  highwayWorldGroup.add(marker);
  distanceMarkers.push(marker);
});

// 3000m Checkered Finish Line Assembly
const finishAssembly = (function buildFinishLine() {
  const group = new THREE.Group();

  const stripTex = createCheckerTexture(false);
  const strip = new THREE.Mesh(
    new THREE.PlaneGeometry(ROAD_HALF_WIDTH * 2, 2.8),
    new THREE.MeshBasicMaterial({
      map: stripTex,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })
  );
  strip.rotation.x = -Math.PI / 2;
  strip.position.y = 0.03;
  group.add(strip);

  const towerMat = new THREE.MeshStandardMaterial({ color: 0xdbe2ea, metalness: 0.72, roughness: 0.35 });
  const towerGeo = new THREE.BoxGeometry(0.75, 8.2, 0.75);
  [-9.1, 9.1].forEach((tx) => {
    const tower = new THREE.Mesh(towerGeo, towerMat);
    tower.position.set(tx, 4.1, 0);
    tower.castShadow = true;
    group.add(tower);

    const beacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.42, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xfbbf24 })
    );
    beacon.position.set(tx, 8.4, 0);
    group.add(beacon);

    const bHalo = makeGlowSprite(glowWarmTex, 0xfbbf24, 0.75);
    bHalo.scale.set(4.5, 4.5, 1);
    bHalo.position.set(tx, 8.4, 0);
    group.add(bHalo);
  });

  const crossBeam = new THREE.Mesh(new THREE.BoxGeometry(19.0, 0.55, 0.75), towerMat);
  crossBeam.position.set(0, 7.8, 0);
  crossBeam.castShadow = true;
  group.add(crossBeam);

  const bannerTex = createCheckerTexture(true);
  const banner = new THREE.Mesh(
    new THREE.BoxGeometry(16.8, 2.6, 0.25),
    new THREE.MeshStandardMaterial({
      map: bannerTex,
      emissive: 0xffffff,
      emissiveMap: bannerTex,
      emissiveIntensity: 0.38,
      roughness: 0.3,
    })
  );
  banner.position.set(0, 6.2, 0);
  banner.castShadow = true;
  group.add(banner);

  return group;
})();
highwayWorldGroup.add(finishAssembly);

// 3D Slanted Falling Rain Particle System (for Stormy Rain mode)
const RAIN_COUNT = 380;
const rainPositions = new Float32Array(RAIN_COUNT * 6);
for (let i = 0; i < RAIN_COUNT; i++) {
  const rx = (Math.random() - 0.5) * 36;
  const ry = Math.random() * 14;
  const rz = -44 + Math.random() * 52;
  rainPositions[i * 6] = rx;
  rainPositions[i * 6 + 1] = ry;
  rainPositions[i * 6 + 2] = rz;
  rainPositions[i * 6 + 3] = rx - 0.14;
  rainPositions[i * 6 + 4] = ry - 1.15;
  rainPositions[i * 6 + 5] = rz + 0.52;
}
const rainGeo = new THREE.BufferGeometry();
rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
const rainMat = new THREE.LineBasicMaterial({ color: 0xdbeafe, transparent: true, opacity: 0.52 });
const rainSystem = new THREE.LineSegments(rainGeo, rainMat);
rainSystem.frustumCulled = false;
rainSystem.visible = false;
scene.add(rainSystem);

// Gentle Falling Snow Particle System (for Snow Valley biome)
const SNOW_COUNT = 320;
const snowPositions = new Float32Array(SNOW_COUNT * 3);
for (let i = 0; i < SNOW_COUNT; i++) {
  snowPositions[i * 3] = (Math.random() - 0.5) * 44;
  snowPositions[i * 3 + 1] = Math.random() * 14;
  snowPositions[i * 3 + 2] = -46 + Math.random() * 54;
}
const snowGeo = new THREE.BufferGeometry();
snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPositions, 3));
const snowMat = new THREE.PointsMaterial({
  color: 0xf8fcff,
  size: 0.24,
  transparent: true,
  opacity: 0.88,
  depthWrite: false,
});
const snowSystem = new THREE.Points(snowGeo, snowMat);
snowSystem.frustumCulled = false;
snowSystem.visible = false;
scene.add(snowSystem);

// =========================================================================
// 5. DETAILED 3D SPORTS BIKE + RIDER MODEL (PLAYER & 3 BOT RACERS)
// =========================================================================
function spinBikeWheels(bike: BuiltBike, wheelRot: number): void {
  if (bike.usingGlb) {
    // Negative X scale in GLB flips Z-rotation direction -> positive wheelRot rolls forward cleanly
    for (let i = 0; i < bike.frontWheelSpinNodes.length; i++) {
      bike.frontWheelSpinNodes[i].rotation.z = -wheelRot;
    }
    for (let i = 0; i < bike.rearWheelSpinNodes.length; i++) {
      bike.rearWheelSpinNodes[i].rotation.z = -wheelRot;
    }
  } else {
    bike.rearWheelFallback.rotation.x = wheelRot;
    bike.frontWheelFallback.rotation.x = wheelRot;
  }
}

const sharedBikeTexOpts = {
  shadowTexture,
  glowRedTex,
  glowWhiteTex,
  glowCyanTex,
  makeGlowSprite,
};

const playerBike = buildSportsBike({
  bodyColor: 0x12151a,
  fairingColor: 0x00e639,
  rimColor: 0x1a1d22,
  neonColor: 0x00e639,
  helmetColor: 0x111317,
  accentColor: 0x00e639,
  preserveOriginalGlb: true,
  hasLights: true,
  ...sharedBikeTexOpts,
});
playerBike.riderGroup.visible = false;
scene.add(playerBike.root);

// Purge & dispose ANY existing rider meshes on the Lobby turntable so only ONE racer can ever exist
function purgeLobbyRacers(): void {
  for (let i = turntableGroup.children.length - 1; i >= 0; i--) {
    const ch = turntableGroup.children[i];
    if (ch.userData && ch.userData.isRiderRoot) {
      turntableGroup.remove(ch);
      disposeObject3D(ch);
    }
  }
}

// Standing 3D Lobby Racer placed beside parked superbike (straight neck/head, upgrades cleanly to /models/racer.glb)
let lobbyRacer: THREE.Object3D = buildLobbyStandingRacer(
  playerBike.jacketMat,
  playerBike.jacketAccentMat,
  playerBike.helmetMat,
  playerBike.visorMat
);
let lobbyRacerGlb: RacerGlbRig | null = null;
purgeLobbyRacers();
lobbyRacer.position.set(0.92, 0.225, 0.15);
lobbyRacer.rotation.y = 0; // Straight forward toward camera
turntableGroup.add(lobbyRacer);

// Multi-Colour AI Opponent Bikes & Mixed-Colour Outfits (Red/White/Black, Royal Blue/Yellow/Cyan, Purple/Cyan/Gold!)
const BOT_CONFIGS = [
  {
    name: 'BOT_ARJUN',
    bodyColor: 0xe50914,
    fairingColor: 0xe50914,
    rimColor: 0x1a1d22,
    helmetColor: 0xe50914,
    suitColor: 0xf8fafc,
    bootsColor: 0x181b22,
    accentColor: 0xe50914,
    labelColor: '#e50914',
    dotHex: '#e50914',
    startLane: 0,
    speedBias: 1.03,
  },
  {
    name: 'BOT_VIKRAM',
    bodyColor: 0x0077ff,
    fairingColor: 0x0077ff,
    rimColor: 0x1a1d22,
    helmetColor: 0xffb703,
    suitColor: 0x1d6fff,
    bootsColor: 0x00f5d4,
    accentColor: 0xffb703,
    labelColor: '#0077ff',
    dotHex: '#0077ff',
    startLane: 1,
    speedBias: 1.00,
  },
  {
    name: 'BOT_ROHAN',
    bodyColor: 0xffb703,
    fairingColor: 0xffb703,
    rimColor: 0x1a1d22,
    helmetColor: 0x00f5d4,
    suitColor: 0x8b5cf6,
    bootsColor: 0xffb703,
    accentColor: 0x00f5d4,
    labelColor: '#ffb703',
    dotHex: '#ffb703',
    startLane: 3,
    speedBias: 0.97,
  },
];

const botRacers = BOT_CONFIGS.map((cfg, idx) => {
  const bike = buildSportsBike({
    bodyColor: cfg.bodyColor,
    fairingColor: cfg.fairingColor,
    rimColor: cfg.rimColor,
    neonColor: cfg.fairingColor,
    helmetColor: cfg.helmetColor,
    accentColor: cfg.accentColor,
    labelText: cfg.name,
    labelColor: cfg.labelColor,
    hasLights: false,
    ...sharedBikeTexOpts,
  });
  scene.add(bike.root);
  return {
    id: idx,
    name: cfg.name,
    dotHex: cfg.dotHex,
    suitColor: cfg.suitColor,
    bootsColor: cfg.bootsColor,
    accentColor: cfg.accentColor,
    helmetColor: cfg.helmetColor,
    startLane: cfg.startLane,
    speedBias: cfg.speedBias,
    bike,
    distance: 0,
    x: LANE_CENTERS[cfg.startLane],
    targetLane: cfg.startLane,
    speed: 0,
    steerVel: 0,
    leanAngle: 0,
    wheelRot: 0,
    thinkTimer: 0,
    crashCooldown: 0,
    finished: false,
    finishTime: 0,
  };
});

// Load /models/superbike.glb ONCE and clone it for Player + ALL 3 AI Bot racers (fully guarded)
try {
  loadSuperbikeTemplate()
    .then((template) => {
      try {
        playerBike.applyGlbModel(template);
        botRacers.forEach((b) => b.bike.applyGlbModel(template));
        if (typeof applyCustomizationToPlayerBike === 'function') {
          applyCustomizationToPlayerBike();
        }
      } catch (err) {
        console.warn('Error installing superbike.glb meshes; keeping procedural fallback:', err);
      }
    })
    .catch((err) => {
      console.warn('superbike.glb failed to load; keeping procedural fallback bike:', err);
    });
} catch (err) {
  console.warn('superbike.glb loader threw synchronously:', err);
}

// Load /models/racer.glb ONCE and clone via SkeletonUtils for standing Lobby racer + Player + ALL AI Bots (fully guarded)
try {
  loadRacerTemplate()
    .then((racerTpl) => {
      try {
        const standingRig = instantiateRacerFromTemplate(racerTpl, {
          mode: 'standing',
          outfit: {
            helmet: 0x00e639,
            top: 0xd0d5dd,
            pants: 0x22262e,
            gloves: 0x00e639,
            boots: 0x181b22,
          },
        });
        purgeLobbyRacers();
        lobbyRacer = standingRig.root;
        lobbyRacerGlb = standingRig;
        lobbyRacer.position.set(0.92, 0.225, 0.15);
        lobbyRacer.rotation.y = 0; // Natural straight forward facing Lobby camera
        turntableGroup.add(lobbyRacer);
      } catch (err) {
        console.warn('Standing racer.glb clone failed; keeping procedural standing racer:', err);
      }

      try {
        playerBike.applyGlbRacer(racerTpl, {
          helmet: 0x00e639,
          top: 0xd0d5dd,
          pants: 0x22262e,
          gloves: 0x00e639,
          boots: 0x181b22,
        });

        botRacers.forEach((b) => {
          b.bike.applyGlbRacer(racerTpl, {
            helmet: b.helmetColor,
            top: b.suitColor,
            pants: 0x1e222a,
            gloves: b.accentColor,
            boots: b.bootsColor,
          });
        });
      } catch (err) {
        console.warn('Seated racer.glb clone failed; keeping procedural seated rider:', err);
      }

      try {
        if (typeof applyCustomizationToPlayerBike === 'function') {
          applyCustomizationToPlayerBike();
        }
      } catch (err) {
        console.warn('Failed to sync suit colors onto racer.glb:', err);
      }
    })
    .catch((err) => {
      console.warn('racer.glb failed to load; keeping procedural fallback rider:', err);
    });
} catch (err) {
  console.warn('racer.glb loader threw synchronously:', err);
}

// =========================================================================
// 6. TRAFFIC VEHICLES (SEDANS, SUVS, CARGO TRUCKS)
// =========================================================================
// Rich glossy RGB paints for traffic vehicles (Red, Royal Blue, Taxi Yellow, Emerald, Orange, Purple)
const CAR_COLORS = [0xd90429, 0x0077b6, 0xffb703, 0x2a9d8f, 0xfb5607, 0x7209b7];
const sharedTireMat = new THREE.MeshStandardMaterial({ color: 0x0d0d0d, roughness: 0.85, metalness: 0.05 });
const sharedRimMat = new THREE.MeshStandardMaterial({ color: 0xdbe2eb, roughness: 0.22, metalness: 0.88 });
// Realistic clear tinted glass for traffic windshields (never solid opaque grey!)
const sharedGlassMat = new THREE.MeshPhysicalMaterial({
  color: 0x0a1628,
  roughness: 0.05,
  metalness: 0.1,
  clearcoat: 1.0,
  transparent: true,
  opacity: 0.24,
  depthWrite: false,
  side: THREE.DoubleSide,
});
const sharedTailMat = new THREE.MeshBasicMaterial({ color: 0xff1a1a });
const sharedHeadMat = new THREE.MeshBasicMaterial({ color: 0xfff6dc });
const sharedBumperMat = new THREE.MeshStandardMaterial({ color: 0x181b21, roughness: 0.58, metalness: 0.35 });

const sharedTrafficAssets = {
  tireMat: sharedTireMat,
  rimMat: sharedRimMat,
  glassMat: sharedGlassMat,
  tailMat: sharedTailMat,
  headMat: sharedHeadMat,
  bumperMat: sharedBumperMat,
  shadowTexture,
  glowAmberTex,
  glowRedTex,
  glowWhiteTex,
  makeGlowSprite,
};

function createTrafficVehicle(type: 'sedan' | 'suv' | 'truck', colorHex: number) {
  return createMultiPartTrafficVehicle(type, colorHex, sharedTrafficAssets);
}

// Fixed reusable traffic pool (6 cars + 3 trucks = 9 active vehicles total for smooth 60 FPS)
// car.glb is verified facing +Z -> rotate by Math.PI (180°) so headlights face forward (-Z)
// truck.glb is verified facing -Z -> rotate by 0 (cab forward, trailer behind!)
const TRAFFIC_COUNT = 9;
const trafficPool: any[] = [];
const TYPES: Array<'sedan' | 'suv' | 'truck'> = [
  'sedan', 'suv', 'truck',
  'sedan', 'suv', 'truck',
  'sedan', 'suv', 'truck',
];
for (let i = 0; i < TRAFFIC_COUNT; i++) {
  const tType = TYPES[i];
  const colorHex = CAR_COLORS[(i * 3 + 1) % CAR_COLORS.length];
  const built = createTrafficVehicle(tType, colorHex);
  // Disable expensive real-time shadows on all traffic meshes
  built.group.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
    }
  });
  scene.add(built.group);
  trafficPool.push({
    mesh: built.group,
    wheels: built.wheels,
    halfWidth: built.halfWidth,
    halfLength: built.halfLength,
    lengthZ: built.halfLength * 2,
    type: tType,
    indMatL: built.indMatL,
    indMatR: built.indMatR,
    indHaloL: built.indHaloL,
    indHaloR: built.indHaloR,
    tailHalos: built.tailHalos,
    headHalos: built.headHalos,
    lane: i % 4,
    targetLane: i % 4,
    x: LANE_CENTERS[i % 4],
    trackDist: 110 + i * 42,
    relZ: -110 - i * 42,
    speed: 18,
    nearMissed: false,
    hitCooldown: 0,
    active: true,
    indicatorDir: 0,      // -1 left, +1 right, 0 off
    indicatorTimer: 0,    // >0 blinking before changing lane
    changeCooldown: 4 + (i % 6) * 1.8,
    changingLane: false,
    yawAngle: 0,
  });
}

// Load /models/car.glb (rotated 180° around Y -> headlights forward down -Z)
// and /models/truck.glb (verified cab forward down -Z) ONCE at startup.
// Pooled clones share BufferGeometry & Materials with castShadow/receiveShadow disabled!
try {
  tryLoadOptionalTrafficModel('/models/car.glb', 4.5, Math.PI).then((carData) => {
    if (!carData) return;
    trafficPool.forEach((v) => {
      if (v.type === 'truck') return;
      for (let c = v.mesh.children.length - 1; c >= 0; c--) {
        const ch = v.mesh.children[c];
        if (!(ch as THREE.Sprite).isSprite) v.mesh.remove(ch);
      }
      // Three.js .clone(true) shares BufferGeometry & Material references (zero deep texture clone!)
      v.mesh.add(carData.template.clone(true));
      v.wheels = []; // Static high-poly GLB mesh avoids per-frame wheel node overhead
      v.lengthZ = carData.lengthZ;
      v.halfLength = carData.halfLength;
      v.halfWidth = Math.min(carData.halfWidth, 1.05);
    });
  });

  tryLoadOptionalTrafficModel('/models/truck.glb', 7.8, 0).then((truckData) => {
    if (!truckData) return;
    trafficPool.forEach((v) => {
      if (v.type !== 'truck') return;
      for (let c = v.mesh.children.length - 1; c >= 0; c--) {
        const ch = v.mesh.children[c];
        if (!(ch as THREE.Sprite).isSprite) v.mesh.remove(ch);
      }
      v.mesh.add(truckData.template.clone(true));
      v.wheels = [];
      v.lengthZ = truckData.lengthZ;
      v.halfLength = truckData.halfLength;
      v.halfWidth = Math.min(truckData.halfWidth, 1.32);
    });
  });
} catch {
  // Multi-part procedural 3D vehicles remain active cleanly if GLBs fail
}

// Spark particle burst on crash
const SPARK_COUNT = 28;
const sparkGeo = new THREE.BoxGeometry(0.08, 0.08, 0.18);
const sparkMat = new THREE.MeshBasicMaterial({ color: 0xffb732 });
const sparks: any[] = [];
for (let i = 0; i < SPARK_COUNT; i++) {
  const m = new THREE.Mesh(sparkGeo, sparkMat);
  m.visible = false;
  scene.add(m);
  sparks.push({ mesh: m, vx: 0, vy: 0, vz: 0, life: 0 });
}

function spawnCrashSparks(px: number) {
  for (let i = 0; i < SPARK_COUNT; i++) {
    const s = sparks[i];
    s.mesh.visible = true;
    s.mesh.position.set(px, 0.65, -0.3);
    s.vx = (Math.random() - 0.5) * 14;
    s.vy = 3 + Math.random() * 7;
    s.vz = (Math.random() - 0.5) * 10;
    s.life = 0.4 + Math.random() * 0.35;
  }
}

// Exhaust flame particle trail during Nitro Boost
const EXHAUST_COUNT = 26;
const exhaustGeo = new THREE.BoxGeometry(0.07, 0.07, 0.34);
const exhaustMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.85 });
const exhaustParticles: any[] = [];
for (let i = 0; i < EXHAUST_COUNT; i++) {
  const em = new THREE.Mesh(exhaustGeo, exhaustMat);
  em.visible = false;
  scene.add(em);
  exhaustParticles.push({ mesh: em, vx: 0, vy: 0, vz: 0, life: 0 });
}
let exhaustCursor = 0;
function emitExhaustParticle(px: number) {
  const side = exhaustCursor % 2 === 0 ? -0.22 : 0.22;
  const p = exhaustParticles[exhaustCursor % EXHAUST_COUNT];
  exhaustCursor++;
  p.mesh.visible = true;
  p.mesh.position.set(px + side, 0.44 + (Math.random() - 0.5) * 0.05, 1.38);
  p.vx = (Math.random() - 0.5) * 0.9;
  p.vy = (Math.random() - 0.5) * 0.5;
  p.vz = 14 + Math.random() * 10;
  p.life = 0.18 + Math.random() * 0.12;
}

// Brake tire smoke & Stormy Rain water spray mist particle pool
const MIST_COUNT = 42;
const mistParticles: any[] = [];
for (let i = 0; i < MIST_COUNT; i++) {
  const mat = new THREE.SpriteMaterial({
    map: glowSmokeTex,
    color: 0xdbeafe,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const sp = new THREE.Sprite(mat);
  sp.visible = false;
  scene.add(sp);
  mistParticles.push({ sprite: sp, mat, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.4, baseScale: 0.45 });
}
let mistCursor = 0;
function emitMistParticle(wx: number, wy: number, wz: number, colorHex: number, scale: number, opacity: number, speedZ: number) {
  const p = mistParticles[mistCursor % MIST_COUNT];
  mistCursor++;
  p.sprite.visible = true;
  p.sprite.position.set(wx, wy, wz);
  p.mat.color.setHex(colorHex);
  p.mat.opacity = opacity;
  p.baseScale = scale;
  p.sprite.scale.set(scale, scale, 1);
  p.vx = (Math.random() - 0.5) * 1.4;
  p.vy = 0.4 + Math.random() * 1.1;
  p.vz = speedZ;
  p.maxLife = 0.28 + Math.random() * 0.24;
  p.life = p.maxLife;
}

// =========================================================================
// 7. REALISTIC MULTI-LAYER WEB AUDIO SOUND ENGINE (100% PROCEDURAL)
// =========================================================================
const audio: any = {
  ctx: null,
  enabled: true,
  engineEnabled: true,
  masterVolume: 0.8,
  masterGain: null,
  rumbleOsc: null,
  growlOsc: null,
  engineFilter: null,
  engineGain: null,
  noiseBuffer: null,
  nitroSource: null,
  nitroGain: null,
  nitroFilter: null,
  rainSource: null,
  rainGain: null,
  lastGear: 1,
  shiftDipTimer: 0,
  started: false,

  createNoiseBuffer: function (ctx: any) {
    const length = ctx.sampleRate * 2;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  },

  init: function () {
    if (this.started) return;
    try {
      const AC = window.AudioContext || (window as any).webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.enabled ? this.masterVolume : 0;
      this.masterGain.connect(this.ctx.destination);

      this.noiseBuffer = this.createNoiseBuffer(this.ctx);

      // Deep Throaty Superbike Exhaust: sawtooth + sub-bass triangle strictly 45Hz–165Hz
      // Both routed through a strong lowpass filter (380Hz–540Hz max) — ZERO high-pitched sine/whine!
      this.engineFilter = this.ctx.createBiquadFilter();
      this.engineFilter.type = 'lowpass';
      this.engineFilter.frequency.value = 390;
      this.engineFilter.Q.value = 1.5;

      this.engineGain = this.ctx.createGain();
      this.engineGain.gain.value = 0.0;

      this.rumbleOsc = this.ctx.createOscillator();
      this.rumbleOsc.type = 'sawtooth';
      this.rumbleOsc.frequency.value = 48;

      this.growlOsc = this.ctx.createOscillator();
      this.growlOsc.type = 'triangle';
      this.growlOsc.frequency.value = 45;

      const rumbleGain = this.ctx.createGain();
      rumbleGain.gain.value = 0.55;
      const growlGain = this.ctx.createGain();
      growlGain.gain.value = 0.85;

      this.rumbleOsc.connect(rumbleGain);
      rumbleGain.connect(this.engineFilter);
      this.growlOsc.connect(growlGain);
      growlGain.connect(this.engineFilter);
      this.engineFilter.connect(this.engineGain);
      this.engineGain.connect(this.masterGain);

      this.rumbleOsc.start();
      this.growlOsc.start();

      // Continuous Nitro Jet Whoosh loop (deeper cutoff to avoid harsh whistling)
      this.nitroSource = this.ctx.createBufferSource();
      this.nitroSource.buffer = this.noiseBuffer;
      this.nitroSource.loop = true;
      this.nitroFilter = this.ctx.createBiquadFilter();
      this.nitroFilter.type = 'bandpass';
      this.nitroFilter.frequency.value = 460;
      this.nitroFilter.Q.value = 0.65;
      this.nitroGain = this.ctx.createGain();
      this.nitroGain.gain.value = 0;
      this.nitroSource.connect(this.nitroFilter);
      this.nitroFilter.connect(this.nitroGain);
      this.nitroGain.connect(this.masterGain);
      this.nitroSource.start();

      // Continuous Ambient Rain Sound loop
      this.rainSource = this.ctx.createBufferSource();
      this.rainSource.buffer = this.noiseBuffer;
      this.rainSource.loop = true;
      const rainFilter = this.ctx.createBiquadFilter();
      rainFilter.type = 'bandpass';
      rainFilter.frequency.value = 1150;
      rainFilter.Q.value = 0.45;
      this.rainGain = this.ctx.createGain();
      this.rainGain.gain.value = 0;
      this.rainSource.connect(rainFilter);
      rainFilter.connect(this.rainGain);
      this.rainGain.connect(this.masterGain);
      this.rainSource.start();

      this.started = true;
    } catch (e) {}
  },

  syncMaster: function () {
    if (!this.started || !this.masterGain || !this.ctx) return;
    this.masterGain.gain.setTargetAtTime(this.enabled ? this.masterVolume : 0, this.ctx.currentTime, 0.04);
  },

  // Deep 6-gear exhaust curve strictly 45Hz idle to 165Hz max RPM with slight gear-shift dip
  updateEngine: function (speedRatio: number, boosting: boolean, active: boolean, dt = 0.016, forcedGear?: number) {
    if (!this.started || !this.ctx) return;
    this.syncMaster();
    if (this.ctx.state === 'suspended' && this.enabled) this.ctx.resume();

    if (!this.enabled || !this.engineEnabled || !active) {
      this.engineGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.07);
      this.nitroGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.07);
      return;
    }

    const now = this.ctx.currentTime;
    const sr = Math.max(0, Math.min(1.25, speedRatio));
    const gear = forcedGear || Math.max(1, Math.min(6, Math.ceil(sr * 5.2)));
    if (gear > this.lastGear && sr > 0.15) {
      this.shiftDipTimer = 0.11;
      this.playShiftPop();
    }
    this.lastGear = gear;
    if (this.shiftDipTimer > 0) this.shiftDipTimer = Math.max(0, this.shiftDipTimer - (dt || 0.016));

    const gearSpan = 1 / 6;
    const inGear = ((sr - (gear - 1) * gearSpan * 0.92) / (gearSpan * 1.15));
    const rpmNorm = Math.max(0.0, Math.min(1.0, 0.18 + inGear * 0.78)) * (this.shiftDipTimer > 0 ? 0.72 : 1.0);

    // Strictly clamp exhaust oscillators between 45Hz idle and 165Hz max RPM
    const rawFreq = 45 + rpmNorm * 106 + (boosting ? 14 : 0);
    const baseFreq = Math.max(45, Math.min(165, rawFreq));
    const subFreq = Math.max(45, Math.min(165, baseFreq * 0.5 + 22.5));

    this.rumbleOsc.frequency.setTargetAtTime(baseFreq, now, 0.045);
    this.growlOsc.frequency.setTargetAtTime(subFreq, now, 0.045);

    // Strong lowpass cutoff strictly 380Hz–540Hz max
    const cutoff = Math.max(380, Math.min(540, 380 + rpmNorm * 140 + (boosting ? 20 : 0)));
    this.engineFilter.frequency.setTargetAtTime(cutoff, now, 0.05);

    // Balanced warm exhaust gain (max 25–30% gain)
    const vol = Math.min(0.28, 0.12 + rpmNorm * 0.13 + (boosting ? 0.03 : 0));
    this.engineGain.gain.setTargetAtTime(vol, now, 0.045);

    // Deep Nitro jet rush
    if (boosting) {
      this.nitroFilter.frequency.setTargetAtTime(460 + sr * 180, now, 0.06);
      this.nitroGain.gain.setTargetAtTime(0.09, now, 0.06);
    } else {
      this.nitroGain.gain.setTargetAtTime(0, now, 0.09);
    }
  },

  updateRain: function (active: boolean) {
    if (!this.started || !this.rainGain || !this.ctx) return;
    const target = (this.enabled && active) ? 0.08 : 0;
    this.rainGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.25);
  },

  playShiftPop: function () {
    if (!this.enabled || !this.engineEnabled || !this.ctx || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const f = this.ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 340;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
    src.connect(f);
    f.connect(g);
    g.connect(this.masterGain);
    src.start(now);
    src.stop(now + 0.1);
  },

  playRevBlip: function () {
    if (!this.enabled || !this.engineEnabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const f = this.ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 420;
    const g = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(52, now);
    osc.frequency.exponentialRampToValueAtTime(128, now + 0.14);
    osc.frequency.exponentialRampToValueAtTime(56, now + 0.34);
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.14, now + 0.05);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
    osc.connect(f);
    f.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.38);
  },

  playCountdownBeep: function (isGo: boolean) {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (isGo) {
      [587.33, 880, 1174.66].forEach((freq) => {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now);
        g.gain.setValueAtTime(0.12, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.42);
        osc.connect(g);
        g.connect(this.masterGain);
        osc.start(now);
        osc.stop(now + 0.44);
      });
      this.playRevBlip();
    } else {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(520, now);
      g.gain.setValueAtTime(0.14, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.connect(g);
      g.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.2);
      this.playRevBlip();
    }
  },

  playHorn: function () {
    if (!this.enabled || !this.ctx) return;
    if (this.ctx.state === 'suspended') this.ctx.resume();
    const now = this.ctx.currentTime;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 950;
    filter.Q.value = 1.4;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.24, now + 0.02);
    g.gain.setValueAtTime(0.24, now + 0.24);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.36);

    // Realistic dual-tone motorcycle horn (~415 Hz + 510 Hz)
    [415, 510].forEach((freq) => {
      const osc = this.ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, now);
      osc.connect(filter);
      osc.start(now);
      osc.stop(now + 0.38);
    });
    filter.connect(g);
    g.connect(this.masterGain);
  },

  playNearMiss: function () {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    // Wind swoosh (Doppler bandpass sweep)
    if (this.noiseBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const f = this.ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 1.8;
      f.frequency.setValueAtTime(1600, now);
      f.frequency.exponentialRampToValueAtTime(320, now + 0.26);
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.001, now);
      ng.gain.linearRampToValueAtTime(0.26, now + 0.05);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      src.connect(f);
      f.connect(ng);
      ng.connect(this.masterGain);
      src.start(now);
      src.stop(now + 0.3);
    }
    // Crisp scoring chime
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(720, now);
    osc.frequency.exponentialRampToValueAtTime(1260, now + 0.13);
    g.gain.setValueAtTime(0.09, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.22);
  },

  playUiClick: function () {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(640, now);
    osc.frequency.exponentialRampToValueAtTime(320, now + 0.055);
    g.gain.setValueAtTime(0.08, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.065);
  },

  playUiHover: function () {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(980, now);
    g.gain.setValueAtTime(0.025, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.035);
  },

  playCrash: function () {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    // Heavy sub-bass chassis impact thud
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(135, now);
    osc.frequency.exponentialRampToValueAtTime(24, now + 0.42);
    g.gain.setValueAtTime(0.32, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.46);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.48);
    // Metallic crunch burst
    if (this.noiseBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const f = this.ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(2800, now);
      f.frequency.exponentialRampToValueAtTime(280, now + 0.34);
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.28, now);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
      src.connect(f);
      f.connect(ng);
      ng.connect(this.masterGain);
      src.start(now);
      src.stop(now + 0.38);

      // Realistic shattered visor glass crack/shard burst (high-passed crystalline tinkles)
      const gSrc = this.ctx.createBufferSource();
      gSrc.buffer = this.noiseBuffer;
      const gf = this.ctx.createBiquadFilter();
      gf.type = 'highpass';
      gf.frequency.setValueAtTime(3400, now);
      const gg = this.ctx.createGain();
      gg.gain.setValueAtTime(0.22, now);
      gg.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      gSrc.connect(gf);
      gf.connect(gg);
      gg.connect(this.masterGain);
      gSrc.start(now);
      gSrc.stop(now + 0.26);

      // Secondary glass shard tinkle pings
      [4200, 5650, 6800, 4950].forEach((freq, idx) => {
        const sOsc = this.ctx.createOscillator();
        const sg = this.ctx.createGain();
        const t0 = now + 0.02 + idx * 0.032;
        sOsc.type = 'triangle';
        sOsc.frequency.setValueAtTime(freq, t0);
        sOsc.frequency.exponentialRampToValueAtTime(freq * 0.65, t0 + 0.12);
        sg.gain.setValueAtTime(0.05, t0);
        sg.gain.exponentialRampToValueAtTime(0.001, t0 + 0.14);
        sOsc.connect(sg);
        sg.connect(this.masterGain);
        sOsc.start(t0);
        sOsc.stop(t0 + 0.15);
      });
    }
  },

  playThunder: function () {
    if (!this.enabled || !this.ctx || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const f = this.ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(220, now);
    f.frequency.exponentialRampToValueAtTime(65, now + 1.6);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.22, now + 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, now + 1.75);
    src.connect(f);
    f.connect(g);
    g.connect(this.masterGain);
    src.start(now);
    src.stop(now + 1.8);
  },

  playFinish: function () {
    if (!this.enabled || !this.ctx) return;
    const now = this.ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + idx * 0.08);
      g.gain.setValueAtTime(0.14, now + idx * 0.08);
      g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.38);
      osc.connect(g);
      g.connect(this.masterGain);
      osc.start(now + idx * 0.08);
      osc.stop(now + idx * 0.08 + 0.4);
    });
  },
};

// =========================================================================
// 8. PROGRESSION, STORE SKINS/SUITS, EVENTS & LOBBY UI (localStorage)
// =========================================================================
const SAVE_KEY = 'asphaltSquadRaces_save_v1';
const LEGACY_SAVE_KEY = 'apexHighway3000_save_v1';

const BIKE_SKINS = [
  {
    id: 'kawasaki_green',
    name: 'Kawasaki Ninja H2R',
    rarity: 'rare',
    desc: 'Deep glossy jet-black fairings with Kawasaki Neon Green accents',
    price: 0,
    bodyColor: 0x14181f,
    fairingColor: 0x00e639,
    rimColor: 0xd4d8df,
    neonColor: 0x00e639,
    roughness: 0.28,
    metalness: 0.15,
    clearcoat: 1.0,
    swatch: '#00e639',
  },
  {
    id: 'default_orange',
    name: 'Apex Race Orange',
    rarity: 'rare',
    desc: 'Factory race orange with gold rims',
    price: 0,
    fairingColor: 0xf97316,
    rimColor: 0xd4a438,
    neonColor: 0xfb923c,
    roughness: 0.2,
    metalness: 0.35,
    clearcoat: 1.0,
    swatch: '#f97316',
  },
  {
    id: 'matte_stealth',
    name: 'Matte Black Stealth',
    rarity: 'rare',
    desc: 'Satin stealth black with crimson rim trim',
    price: 400,
    fairingColor: 0x16181f,
    rimColor: 0x334155,
    neonColor: 0xef4444,
    roughness: 0.72,
    metalness: 0.25,
    clearcoat: 0.08,
    swatch: '#1e293b',
  },
  {
    id: 'neon_cyber',
    name: 'Neon Cyber Blue',
    rarity: 'epic',
    desc: 'Electric metallic blue with glowing cyan trim',
    price: 850,
    fairingColor: 0x0284c7,
    rimColor: 0x22d3ee,
    neonColor: 0x22d3ee,
    roughness: 0.18,
    metalness: 0.65,
    clearcoat: 1.0,
    swatch: '#06b6d4',
  },
  {
    id: 'inferno_red',
    name: 'Inferno Red',
    rarity: 'epic',
    desc: 'Deep candy crimson with bronze-gold rims',
    price: 1200,
    fairingColor: 0xdc2626,
    rimColor: 0xfbbf24,
    neonColor: 0xf97316,
    roughness: 0.16,
    metalness: 0.55,
    clearcoat: 1.0,
    swatch: '#dc2626',
  },
  {
    id: 'royal_gold',
    name: 'Royal Gold',
    rarity: 'legendary',
    desc: 'Anodized gold metallic with champagne accents',
    price: 2000,
    fairingColor: 0xeab308,
    rimColor: 0xfef08a,
    neonColor: 0xffffff,
    roughness: 0.2,
    metalness: 0.92,
    clearcoat: 1.0,
    swatch: '#eab308',
  },
  {
    id: 'grandmaster_apex',
    name: 'Grandmaster Crimson',
    rarity: 'legendary',
    desc: 'Exclusive Ranked Grandmaster skin — obsidian & molten crimson',
    price: 999999,
    exclusive: true,
    bodyColor: 0x0f0b14,
    fairingColor: 0xf43f5e,
    rimColor: 0xfbbf24,
    neonColor: 0xf43f5e,
    roughness: 0.18,
    metalness: 0.22,
    clearcoat: 1.0,
    swatch: '#f43f5e',
  },
];

const RACER_SUITS = [
  {
    id: 'street_pro',
    name: 'Street Pro',
    rarity: 'rare',
    desc: 'Charcoal leather jacket & pearl helmet',
    price: 0,
    jacketColor: 0x1d222e,
    accentColor: 0xf97316,
    helmetColor: 0xf1f5f9,
    visorColor: 0x0f172a,
    visorEmissive: 0x000000,
    visorGlow: 0,
    swatch: '#f1f5f9',
  },
  {
    id: 'night_ops',
    name: 'Shadow Ops Suit',
    rarity: 'epic',
    desc: 'Obsidian armor with glowing ruby visor',
    price: 500,
    jacketColor: 0x0f1117,
    accentColor: 0xef4444,
    helmetColor: 0x18181b,
    visorColor: 0xef4444,
    visorEmissive: 0xef4444,
    visorGlow: 1.25,
    swatch: '#ef4444',
  },
  {
    id: 'cyber_volt',
    name: 'Cyber Volt Suit',
    rarity: 'epic',
    desc: 'Slate navy suit with glowing cyan HUD visor',
    price: 900,
    jacketColor: 0x0f172a,
    accentColor: 0x06b6d4,
    helmetColor: 0xe0f2fe,
    visorColor: 0x22d3ee,
    visorEmissive: 0x22d3ee,
    visorGlow: 1.5,
    swatch: '#22d3ee',
  },
  {
    id: 'apex_champ',
    name: 'Apex Champion Suit',
    rarity: 'legendary',
    desc: 'Alpine white leather, gold helmet & iridium visor',
    price: 1500,
    jacketColor: 0xe2e8f0,
    accentColor: 0xf59e0b,
    helmetColor: 0xfbbf24,
    visorColor: 0xf59e0b,
    visorEmissive: 0xf59e0b,
    visorGlow: 1.3,
    swatch: '#fbbf24',
  },
  {
    id: 'grandmaster_suit',
    name: 'Grandmaster Warlord',
    rarity: 'legendary',
    desc: 'Exclusive Ranked Grandmaster suit — obsidian, crimson & gold visor',
    price: 999999,
    exclusive: true,
    jacketColor: 0x160f1d,
    accentColor: 0xf43f5e,
    helmetColor: 0xfbbf24,
    visorColor: 0xf43f5e,
    visorEmissive: 0xf43f5e,
    visorGlow: 1.6,
    swatch: '#f43f5e',
  },
];

function formatCountdownMs(ms: number) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function isUnlimitedRoomActive() {
  return (playerData.unlimitedRoomUntil || 0) > Date.now();
}

const EVENTS_CONFIG = [
  {
    id: 'first_race',
    title: 'First Asphalt Sprint',
    desc: 'Complete 1 race to earn starter gold',
    rewardText: '+350 Gold',
    target: 1,
    progress: (d: any) => d.stats.totalRaces,
    formatProgress: (d: any) => `${Math.min(1, d.stats.totalRaces)} / 1 race`,
    claim: (d: any) => { d.coins += 350; },
  },
  {
    id: 'play_5min',
    title: 'Endurance Rider',
    desc: 'Play for 5 minutes total across races & lobby',
    rewardText: '+1,000 Gold',
    target: 300,
    progress: (d: any) => d.stats.totalPlaySeconds,
    formatProgress: (d: any) => {
      const s = Math.min(300, Math.floor(d.stats.totalPlaySeconds));
      return `${Math.floor(s / 60)}m ${s % 60}s / 5m 0s`;
    },
    claim: (d: any) => { d.coins += 1000; },
  },
  {
    id: 'play_10min_room',
    title: 'Room Host Pass',
    desc: 'Play 10 minutes total -> Unlock 10-Hour Unlimited Room Card',
    rewardText: '10h Unlimited Card',
    target: 600,
    progress: (d: any) => d.stats.totalPlaySeconds,
    formatProgress: (d: any) => {
      const s = Math.min(600, Math.floor(d.stats.totalPlaySeconds));
      return `${Math.floor(s / 60)}m ${s % 60}s / 10m 0s`;
    },
    claim: (d: any) => {
      const base = Math.max(Date.now(), d.unlimitedRoomUntil || 0);
      d.unlimitedRoomUntil = base + 10 * 3600 * 1000;
    },
  },
  {
    id: 'play_60min_card',
    title: 'Marathon Squad Leader',
    desc: 'Play 1 hour total -> Claim a Standard Room Card',
    rewardText: '+1 Room Card',
    target: 3600,
    progress: (d: any) => d.stats.totalPlaySeconds,
    formatProgress: (d: any) => {
      const s = Math.min(3600, Math.floor(d.stats.totalPlaySeconds));
      return `${Math.floor(s / 60)}m ${s % 60}s / 60m 0s`;
    },
    claim: (d: any) => { d.roomCards = (d.roomCards || 0) + 1; },
  },
  {
    id: 'win_3',
    title: 'Highway Champion',
    desc: 'Win 3 races (1st Place)',
    rewardText: 'Unlock Neon Cyber Skin',
    target: 3,
    progress: (d: any) => d.stats.totalWins,
    formatProgress: (d: any) => `${Math.min(3, d.stats.totalWins)} / 3 wins`,
    claim: (d: any) => {
      if (!d.ownedSkins.includes('neon_cyber')) {
        d.ownedSkins.push('neon_cyber');
        d.equippedSkin = 'neon_cyber';
      } else {
        d.coins += 850;
      }
    },
  },
  {
    id: 'reach_lvl5',
    title: 'Squad Contender',
    desc: 'Reach Player Level 5',
    rewardText: '+3 Tokens & +500 Gold',
    target: 5,
    progress: (d: any) => d.level,
    formatProgress: (d: any) => `Level ${Math.min(5, d.level)} / 5`,
    claim: (d: any) => { d.tokens += 3; d.coins += 500; },
  },
];

function xpNeededForLevel(lvl: number) {
  return 120 + (lvl - 1) * 35;
}

interface RankedTierDef {
  id: string;
  name: string;
  minRp: number;
  color: string;
  accent: string;
  glow: string;
  rewardText: string;
  claim: (d: any) => void;
}

const RANKED_TIERS: RankedTierDef[] = [
  {
    id: 'bronze',
    name: 'Bronze',
    minRp: 0,
    color: '#d97706',
    accent: '#fbbf24',
    glow: 'rgba(217,119,6,0.45)',
    rewardText: '+200 Gold',
    claim: (d) => { d.coins += 200; },
  },
  {
    id: 'silver',
    name: 'Silver',
    minRp: 300,
    color: '#cbd5e1',
    accent: '#f8fafc',
    glow: 'rgba(203,213,225,0.45)',
    rewardText: '+400 Gold · +1 Token',
    claim: (d) => { d.coins += 400; d.tokens += 1; },
  },
  {
    id: 'gold',
    name: 'Gold',
    minRp: 700,
    color: '#fbbf24',
    accent: '#fef08a',
    glow: 'rgba(251,191,36,0.5)',
    rewardText: '+750 Gold · +1 Room Card',
    claim: (d) => { d.coins += 750; d.roomCards = (d.roomCards || 0) + 1; },
  },
  {
    id: 'platinum',
    name: 'Platinum',
    minRp: 1200,
    color: '#2dd4bf',
    accent: '#99f6e4',
    glow: 'rgba(45,212,191,0.5)',
    rewardText: '+1,200 Gold · +2 Tokens',
    claim: (d) => { d.coins += 1200; d.tokens += 2; },
  },
  {
    id: 'diamond',
    name: 'Diamond',
    minRp: 1800,
    color: '#38bdf8',
    accent: '#bae6fd',
    glow: 'rgba(56,189,248,0.55)',
    rewardText: '+2,000 Gold · +2 Room Cards',
    claim: (d) => { d.coins += 2000; d.roomCards = (d.roomCards || 0) + 2; },
  },
  {
    id: 'heroic',
    name: 'Heroic',
    minRp: 2500,
    color: '#ef4444',
    accent: '#fca5a5',
    glow: 'rgba(239,68,68,0.58)',
    rewardText: '+3,500 Gold · +4 Tokens · +2 Room Cards',
    claim: (d) => { d.coins += 3500; d.tokens += 4; d.roomCards = (d.roomCards || 0) + 2; },
  },
  {
    id: 'grandmaster',
    name: 'Grandmaster',
    minRp: 3500,
    color: '#f43f5e',
    accent: '#fde047',
    glow: 'rgba(244,63,94,0.68)',
    rewardText: 'Exclusive Grandmaster Bike & Suit Skins · +5,000 Gold',
    claim: (d) => {
      d.coins += 5000;
      if (!d.ownedSkins.includes('grandmaster_apex')) d.ownedSkins.push('grandmaster_apex');
      if (!d.ownedSuits.includes('grandmaster_suit')) d.ownedSuits.push('grandmaster_suit');
      d.equippedSkin = 'grandmaster_apex';
      d.equippedSuit = 'grandmaster_suit';
    },
  },
];

function getRankTierByRp(rp: number): RankedTierDef {
  let current = RANKED_TIERS[0];
  for (let i = 0; i < RANKED_TIERS.length; i++) {
    if (rp >= RANKED_TIERS[i].minRp) current = RANKED_TIERS[i];
  }
  return current;
}

function getRankTier(_level: number) {
  return getRankTierByRp(playerData ? (playerData.rankPoints || 0) : 0);
}

function createRankCrestSvg(tier: RankedTierDef, size = 40): string {
  const starOrCrown = tier.id === 'grandmaster'
    ? `<polygon points="20,10 23,18 31,15 27,26 13,26 9,15 17,18" fill="${tier.accent}" stroke="#fff" stroke-width="0.8"/>`
    : tier.id === 'heroic'
      ? `<polygon points="20,10 24,19 32,20 25,25 27,32 20,27 13,32 15,25 8,20 16,19" fill="${tier.accent}"/>`
      : tier.id === 'diamond'
        ? `<polygon points="20,10 29,20 20,30 11,20" fill="${tier.accent}" opacity="0.95"/>`
        : tier.id === 'platinum'
          ? `<polygon points="20,11 28,16 28,25 20,30 12,25 12,16" fill="${tier.accent}" opacity="0.9"/>`
          : `<polygon points="20,12 22.8,17.8 29,18.6 24.5,23 25.6,29 20,26 14.4,29 15.5,23 11,18.6 17.2,17.8" fill="${tier.accent}" opacity="0.92"/>`;
  return `<svg viewBox="0 0 40 40" width="${size}" height="${size}" style="filter:drop-shadow(0 0 6px ${tier.glow});" aria-hidden="true">
    <path d="M20 3 L35 9 L33 25 L20 37 L7 25 L5 9 Z" fill="#0f172a" stroke="${tier.color}" stroke-width="2.6"/>
    <path d="M20 7 L31 11.5 L29.5 23.5 L20 32.5 L10.5 23.5 L9 11.5 Z" fill="${tier.color}" fill-opacity="0.28" stroke="${tier.accent}" stroke-width="1"/>
    ${starOrCrown}
  </svg>`;
}

function countReadyRankRewards(): number {
  const rp = playerData.rankPoints || 0;
  const claimed = playerData.claimedRankRewards || [];
  let c = 0;
  for (let i = 0; i < RANKED_TIERS.length; i++) {
    if (rp >= RANKED_TIERS[i].minRp && !claimed.includes(RANKED_TIERS[i].id)) c++;
  }
  return c;
}

function loadPlayerData() {
  const isMobileOrTouch =
    window.innerWidth <= 960 ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
    'ontouchstart' in window;
  const defaultGraphicsMode = isMobileOrTouch ? 'smooth' : 'high';
  const fallback = {
    playerName: 'STRIKER_01',
    playerId: '0000001',
    level: 1,
    xp: 0,
    rankPoints: 0,
    coins: 500,
    tokens: 2,
    roomCards: 1, // 1 free starter Room Card
    unlimitedRoomUntil: 0,
    upgrades: { topSpeed: 1, mobility: 1, brake: 1 },
    ownedSkins: ['kawasaki_green', 'default_orange'],
    equippedSkin: 'kawasaki_green',
    ownedSuits: ['street_pro'],
    equippedSuit: 'street_pro',
    stats: { totalPlaySeconds: 0, totalWins: 0, totalRaces: 0, bestNearMissScore: 0 },
    claimedEvents: [],
    claimedRankRewards: [] as string[],
    selectedMode: 'ranked',
    selectedBiome: 'nature',
    selectedWeather: 'sunset',
    settings: {
      volume: 80,
      engineSfx: true,
      graphics: defaultGraphicsMode,
      sensitivity: 100,
      steerMode: 'buttons',
    },
  };
  try {
    const raw = localStorage.getItem(SAVE_KEY) || localStorage.getItem(LEGACY_SAVE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const rawSet = parsed.settings || {};
    const legacyWeather = ['sunset', 'night', 'rain'].includes(parsed.selectedMap) ? parsed.selectedMap : 'sunset';
    return {
      playerName: String(parsed.playerName || fallback.playerName).slice(0, 14) || fallback.playerName,
      playerId: String(parsed.playerId || fallback.playerId),
      level: THREE.MathUtils.clamp(Number(parsed.level) || 1, 1, 100),
      xp: Math.max(0, Number(parsed.xp) || 0),
      rankPoints: Math.max(0, Number(parsed.rankPoints) || 0),
      coins: Math.max(0, Number(parsed.coins ?? fallback.coins)),
      tokens: Math.max(0, Number(parsed.tokens ?? fallback.tokens)),
      roomCards: parsed.roomCards !== undefined ? Math.max(0, Number(parsed.roomCards) || 0) : 1,
      unlimitedRoomUntil: Math.max(0, Number(parsed.unlimitedRoomUntil) || 0),
      upgrades: {
        topSpeed: THREE.MathUtils.clamp(Number(parsed.upgrades && parsed.upgrades.topSpeed) || 1, 1, 10),
        mobility: THREE.MathUtils.clamp(Number(parsed.upgrades && parsed.upgrades.mobility) || 1, 1, 10),
        brake: THREE.MathUtils.clamp(Number(parsed.upgrades && parsed.upgrades.brake) || 1, 1, 10),
      },
      ownedSkins: (() => {
        const list = Array.isArray(parsed.ownedSkins) && parsed.ownedSkins.length ? [...parsed.ownedSkins] : ['kawasaki_green', 'default_orange'];
        if (!list.includes('kawasaki_green')) list.unshift('kawasaki_green');
        return list;
      })(),
      equippedSkin: parsed.equippedSkin || 'kawasaki_green',
      ownedSuits: Array.isArray(parsed.ownedSuits) && parsed.ownedSuits.length ? parsed.ownedSuits : ['street_pro'],
      equippedSuit: parsed.equippedSuit || 'street_pro',
      stats: {
        totalPlaySeconds: Math.max(0, Number(parsed.stats && parsed.stats.totalPlaySeconds) || 0),
        totalWins: Math.max(0, Number(parsed.stats && parsed.stats.totalWins) || 0),
        totalRaces: Math.max(0, Number(parsed.stats && parsed.stats.totalRaces) || 0),
        bestNearMissScore: Math.max(0, Number(parsed.stats && parsed.stats.bestNearMissScore) || 0),
      },
      claimedEvents: Array.isArray(parsed.claimedEvents) ? parsed.claimedEvents : [],
      claimedRankRewards: Array.isArray(parsed.claimedRankRewards) ? parsed.claimedRankRewards : [],
      selectedMode: parsed.selectedMode === 'classic' ? 'classic' : 'ranked',
      selectedBiome: BIOME_IDS.includes(parsed.selectedBiome) ? parsed.selectedBiome : 'nature',
      selectedWeather: ['sunset', 'night', 'rain'].includes(parsed.selectedWeather) ? parsed.selectedWeather : legacyWeather,
      settings: {
        volume: THREE.MathUtils.clamp(rawSet.volume !== undefined ? Number(rawSet.volume) : 80, 0, 100),
        engineSfx: rawSet.engineSfx !== false,
        graphics: rawSet.graphics === 'smooth' || rawSet.graphics === 'medium' ? 'smooth' : (rawSet.graphics === 'high' ? 'high' : defaultGraphicsMode),
        sensitivity: THREE.MathUtils.clamp(rawSet.sensitivity !== undefined ? Number(rawSet.sensitivity) : 100, 50, 180),
        steerMode: rawSet.steerMode === 'tilt' ? 'tilt' : 'buttons',
      },
    };
  } catch (e) {
    return fallback;
  }
}

const playerData = loadPlayerData();

function savePlayerData() {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(playerData));
  } catch (e) {}
}

function applyCustomizationToPlayerBike(overrideSkinId?: string | null, overrideSuitId?: string | null) {
  const skinId = overrideSkinId || playerData.equippedSkin;
  const suitId = overrideSuitId || playerData.equippedSuit;
  const skin = (BIKE_SKINS.find((s) => s.id === skinId) || BIKE_SKINS[0]) as any;
  const suit = RACER_SUITS.find((s) => s.id === suitId) || RACER_SUITS[0];

  // Preserve 100% original Kawasaki Ninja H2 GLB PBR materials by default.
  // Only apply a subtle color tint to main fairing/body meshes when a different Store/Vault skin is equipped!
  if (skin.id === 'kawasaki_green') {
    playerBike.setFairingTint(null);
  } else {
    playerBike.setFairingTint(skin.fairingColor);
  }
  playerBike.bodyFairingMat.color.setHex(skin.bodyColor ?? skin.fairingColor);
  playerBike.fairingMat.color.setHex(skin.fairingColor);
  playerBike.rimMat.color.setHex(skin.rimColor);
  playerBike.neonMat.color.setHex(skin.neonColor);
  playerBike.neonMat.emissive.setHex(skin.neonColor);
  podiumTopRingMat.color.setHex(skin.neonColor);
  podiumTopRingMat.emissive.setHex(skin.neonColor);

  playerBike.jacketMat.color.setHex(suit.jacketColor);
  playerBike.jacketAccentMat.color.setHex(suit.accentColor);
  playerBike.helmetMat.color.setHex(suit.helmetColor);
  playerBike.visorMat.color.setHex(suit.visorColor);
  playerBike.visorMat.emissive.setHex(suit.visorEmissive);
  playerBike.visorMat.emissiveIntensity = suit.visorGlow;

  // Multi-part mixed-colour outfit tints on real /models/racer.glb (preserves embedded PBR textures!)
  const mixedOutfit = suit.id === 'street_pro'
    ? { helmet: 0x00e639, top: 0xd8dce3, pants: 0x262a32, gloves: 0x00e639, boots: 0x20242c }
    : { helmet: suit.accentColor, top: suit.jacketColor === 0x0f1117 ? 0x6b7280 : suit.jacketColor, pants: 0x262a32, gloves: suit.accentColor, boots: suit.helmetColor === 0x18181b ? 0xef4444 : suit.helmetColor };

  if (lobbyRacerGlb) {
    lobbyRacerGlb.setOutfitColors(mixedOutfit);
  }
  if (playerBike.glbRacer) {
    playerBike.glbRacer.setOutfitColors(mixedOutfit);
  }
}
applyCustomizationToPlayerBike();

function applyGraphicsQuality() {
  const isHigh = playerData.settings.graphics === 'high';
  const enableShadows = isHigh && !isSoftwareGl;
  renderer.shadowMap.enabled = enableShadows;
  sunKeyLight.castShadow = enableShadows;
  const haloMult = isHigh ? 1.0 : 0.35;
  for (let i = 0; i < bloomHaloMaterials.length; i++) {
    const m = bloomHaloMaterials[i];
    m.opacity = (m.userData.baseOpacity || 0.5) * haloMult;
  }
  // Smooth Mode (default on mobile): pixelRatio = 1, ~70% fewer rain lines, ~40% fewer instanced trees
  renderer.setPixelRatio(isSoftwareGl ? 1 : (isHigh ? Math.min(window.devicePixelRatio || 1, 1.5) : 1));
  const activeRainCount = isHigh ? RAIN_COUNT : Math.floor(RAIN_COUNT * 0.3);
  rainGeo.setDrawRange(0, activeRainCount * 2);
  const activeTreeCount = isHigh ? 80 : 48;
  for (let c = 0; c < mountainChunks.length; c++) {
    if (mountainChunks[c].trunks) mountainChunks[c].trunks.count = activeTreeCount;
    if (mountainChunks[c].crowns) mountainChunks[c].crowns.count = activeTreeCount;
  }
}

function setPlayerHeadlightIntensity(mainIntensity: number, fillIntensity: number) {
  if (playerBike.headlightSpots && playerBike.headlightSpots.length >= 2) {
    playerBike.headlightSpots[0].intensity = mainIntensity;
    playerBike.headlightSpots[1].intensity = fillIntensity;
  } else if (playerBike.headlightSpot) {
    playerBike.headlightSpot.intensity = mainIntensity;
  }
}

function applyMapPreset(weatherPreset?: string, biomePreset?: string) {
  const isHigh = playerData.settings.graphics === 'high';
  const weather = (weatherPreset && ['sunset', 'night', 'rain'].includes(weatherPreset) ? weatherPreset : (game.activeWeather || playerData.selectedWeather || 'sunset')) as 'sunset' | 'night' | 'rain';
  const biome = (biomePreset && BIOME_IDS.includes(biomePreset) ? biomePreset : (game.activeBiome || playerData.selectedBiome || 'nature')) as 'nature' | 'city' | 'desert' | 'snow';

  if (game.phase === 'lobby') {
    lobbyStageGroup.visible = true;
    highwayWorldGroup.visible = false;
    skyDome.visible = false;
    sunGroup.visible = false;
    rainSystem.visible = false;
    snowSystem.visible = false;
    audio.updateRain(false);
    scene.background = sceneBgColor;
    sceneBgColor.setHex(0x0b132b);
    scene.environmentIntensity = 0.78;
    scene.backgroundIntensity = 1.0;
    scene.fog = new THREE.Fog(0x0b132b, 38, 125);
    ambientLight.color.setHex(0xdce8f8);
    ambientLight.intensity = 0.28;
    hemiLight.color.setHex(0xb8d4ff);
    hemiLight.groundColor.setHex(0x121418);
    hemiLight.intensity = 0.55;
    sunKeyLight.color.setHex(0xfff1dc);
    sunKeyLight.intensity = 1.65;
    rimLight.color.setHex(0x38bdf8);
    rimLight.intensity = 0.95;
    setPlayerHeadlightIntensity(6.5, 3.0);
    for (let i = 0; i < trafficPool.length; i++) {
      trafficPool[i].headHalos.forEach((h: THREE.Sprite) => { h.visible = false; });
    }
    applyGraphicsQuality();
    return;
  }

  // Toggle 4 distinct biome backdrop chunks & roadside segment props
  for (let c = 0; c < mountainChunks.length; c++) {
    mountainChunks[c].hills.visible = biome === 'nature';
    mountainChunks[c].peaks.visible = biome === 'nature';
    if (mountainChunks[c].trunks) mountainChunks[c].trunks.visible = biome === 'nature' || biome === 'snow';
    if (mountainChunks[c].crowns) mountainChunks[c].crowns.visible = biome === 'nature' || biome === 'snow';
  }
  for (let c = 0; c < citySkylineChunks.length; c++) {
    citySkylineChunks[c].a.visible = biome === 'city';
    citySkylineChunks[c].b.visible = biome === 'city';
    if (citySkylineChunks[c].c) citySkylineChunks[c].c.visible = biome === 'city';
  }
  for (let c = 0; c < desertChunks.length; c++) {
    desertChunks[c].a.visible = biome === 'desert';
    desertChunks[c].b.visible = biome === 'desert';
  }
  for (let c = 0; c < snowMountainChunks.length; c++) {
    snowMountainChunks[c].a.visible = biome === 'snow';
    snowMountainChunks[c].b.visible = biome === 'snow';
  }
  for (let i = 0; i < highwaySegments.length; i++) {
    const bp = highwaySegments[i].userData.biomeProps;
    if (bp) {
      bp.nature.visible = biome === 'nature';
      bp.city.visible = biome === 'city';
      bp.desert.visible = biome === 'desert';
      bp.snow.visible = biome === 'snow';
    }
  }

  terrainMat.map = biomeTerrainTextures[biome] || biomeTerrainTextures.nature;
  terrainMat.needsUpdate = true;
  snowSystem.visible = biome === 'snow';

  lobbyStageGroup.visible = false;
  highwayWorldGroup.visible = true;
  skyDome.visible = true;
  const skyKey = weather === 'sunset' ? (biome === 'nature' ? 'sunset' : `${biome}_sunset`) : weather;
  skyDomeMat.map = skyTextures[skyKey] || skyTextures.sunset;
  skyDomeMat.needsUpdate = true;

  // Horizon-tinted fog pushed FAR into the distance (never blankets road, bike, or nearby props!)
  const biomeFogHex: Record<string, Record<string, number>> = {
    sunset: { nature: 0x99ccff, city: 0x0b132b, desert: 0xf4c986, snow: 0xcbe8ff },
    night:  { nature: 0x0b132b, city: 0x0b132b, desert: 0x161224, snow: 0x10203a },
    rain:   { nature: 0x465d78, city: 0x2d3c52, desert: 0x7a6a58, snow: 0x7a96b3 },
  };
  const fogHex = biomeFogHex[weather][biome];

  if (weather === 'night') {
    sunGroup.visible = true;
    sunCoreMat.color.setHex(0xeef6ff);
    sunHaloMat.color.setHex(biome === 'city' ? 0x00f5d4 : 0x60a5fa);
    sunHaloMat.userData.baseOpacity = 0.48;
    sunCorona.material.color.setHex(biome === 'city' ? 0x67e8f9 : 0x93c5fd);
    sunCorona.material.userData.baseOpacity = 0.30;
    scene.background = sceneBgColor;
    sceneBgColor.setHex(fogHex);
    scene.environmentIntensity = 0.38;
    scene.fog = new THREE.FogExp2(fogHex, biome === 'city' ? 0.0021 : 0.0019);
    ambientLight.color.setHex(0x8aa8d6);
    ambientLight.intensity = 0.18;
    hemiLight.color.setHex(biome === 'city' ? 0x4c6fa8 : 0x3b588c);
    hemiLight.groundColor.setHex(biome === 'snow' ? 0x24364d : 0x0b101b);
    hemiLight.intensity = biome === 'snow' ? 0.56 : 0.42;
    sunKeyLight.color.setHex(biome === 'city' ? 0x8be9fd : 0x93c5fd);
    sunKeyLight.intensity = biome === 'snow' ? 1.1 : 0.85;
    rimLight.color.setHex(biome === 'city' ? 0xff007f : 0x818cf8);
    rimLight.intensity = 0.92;
    asphaltMat.roughness = 0.46;
    asphaltMat.metalness = 0.16;
    asphaltMat.color.setHex(biome === 'snow' ? 0xcad9ea : 0xffffff);
    terrainMat.color.setHex(biome === 'snow' ? 0x94aec9 : (biome === 'desert' ? 0x705336 : 0xffffff));
    groundGlowMat.color.setHex(biome === 'city' ? 0x00f5d4 : 0xffd070);
    groundGlowMat.opacity = isHigh ? (biome === 'city' ? 0.42 : 0.34) : 0.18;
    wetStreakMat.opacity = isHigh ? 0.08 : 0.0;
    bulbMat.color.setHex(biome === 'city' ? 0xa5f3fc : 0xfff3c4);
    for (let i = 0; i < lampHalos.length; i++) lampHalos[i].material.userData.baseOpacity = biome === 'city' ? 0.86 : 0.72;
    rainSystem.visible = false;
    audio.updateRain(false);
    setPlayerHeadlightIntensity(38, 18);
    for (let i = 0; i < trafficPool.length; i++) {
      trafficPool[i].headHalos.forEach((h: THREE.Sprite) => { h.visible = true; });
    }
  } else if (weather === 'rain') {
    sunGroup.visible = false;
    scene.background = sceneBgColor;
    sceneBgColor.setHex(fogHex);
    scene.environmentIntensity = 0.52;
    scene.fog = new THREE.FogExp2(fogHex, 0.0026);
    ambientLight.color.setHex(0xb8cbe0);
    ambientLight.intensity = 0.24;
    hemiLight.color.setHex(0x9cb4cf);
    hemiLight.groundColor.setHex(biome === 'snow' ? 0x455a70 : 0x202c26);
    hemiLight.intensity = biome === 'snow' ? 0.68 : 0.56;
    sunKeyLight.color.setHex(0xd2e4fa);
    sunKeyLight.intensity = 1.35;
    rimLight.color.setHex(0x38bdf8);
    rimLight.intensity = 0.8;
    asphaltMat.roughness = 0.24;
    asphaltMat.metalness = 0.35;
    asphaltMat.color.setHex(0xaeb9c7);
    terrainMat.color.setHex(biome === 'snow' ? 0xd2e2f2 : (biome === 'desert' ? 0xc2a17c : 0xa3b8a8));
    groundGlowMat.color.setHex(biome === 'city' ? 0x00f5d4 : 0xffcc70);
    groundGlowMat.opacity = isHigh ? 0.28 : 0.14;
    wetStreakMat.opacity = isHigh ? 0.24 : 0.08;
    bulbMat.color.setHex(0xe0f2fe);
    for (let i = 0; i < lampHalos.length; i++) lampHalos[i].material.userData.baseOpacity = 0.56;
    rainSystem.visible = true;
    audio.updateRain(!game.paused);
    setPlayerHeadlightIntensity(28, 14);
    for (let i = 0; i < trafficPool.length; i++) {
      trafficPool[i].headHalos.forEach((h: THREE.Sprite) => { h.visible = true; });
    }
  } else {
    // Crisp, vivid daytime / twilight-city RGB palette per biome
    // Use real Poly Haven 360° HDRI sky.hdr as background on outdoor maps (Nature, Desert, Snow)
    const useOutdoorHdriBg = biome !== 'city' && cachedHdriBgTex !== null;
    if (useOutdoorHdriBg) {
      scene.background = cachedHdriBgTex;
      scene.backgroundIntensity = biome === 'snow' ? 0.88 : (biome === 'desert' ? 0.84 : 0.82);
      scene.environmentIntensity = 0.82;
      skyDome.visible = false;
    } else {
      scene.background = sceneBgColor;
      scene.backgroundIntensity = 1.0;
      scene.environmentIntensity = biome === 'city' ? 0.58 : 0.82;
      skyDome.visible = true;
    }
    sunGroup.visible = biome !== 'city';
    sunCoreMat.color.setHex(biome === 'snow' ? 0xffffff : 0xfff8dc);
    sunHaloMat.color.setHex(biome === 'desert' ? 0xffc364 : (biome === 'snow' ? 0xdbeafe : 0xffe4a0));
    sunHaloMat.userData.baseOpacity = biome === 'desert' ? 0.82 : 0.72;
    sunCorona.material.color.setHex(biome === 'desert' ? 0xffd088 : (biome === 'snow' ? 0xe0f2fe : 0xfff1c4));
    sunCorona.material.userData.baseOpacity = biome === 'desert' ? 0.48 : 0.40;
    sceneBgColor.setHex(fogHex);
    scene.fog = new THREE.FogExp2(fogHex, biome === 'city' ? 0.00175 : (biome === 'desert' ? 0.00165 : (biome === 'snow' ? 0.0015 : 0.0014)));
    ambientLight.color.setHex(biome === 'city' ? 0x9cb8ea : 0xeef5ff);
    ambientLight.intensity = biome === 'city' ? 0.20 : 0.26;
    hemiLight.color.setHex(biome === 'city' ? 0x4b6fa8 : (biome === 'snow' ? 0x93c5fd : (biome === 'desert' ? 0xfce0b0 : 0x7dd3fc)));
    hemiLight.groundColor.setHex(biome === 'snow' ? 0x6b829c : (biome === 'desert' ? 0x8a5828 : (biome === 'city' ? 0x111827 : 0x244020)));
    hemiLight.intensity = biome === 'city' ? 0.46 : 0.62;
    sunKeyLight.color.setHex(biome === 'city' ? 0xa5f3fc : (biome === 'snow' ? 0xf8fcff : (biome === 'desert' ? 0xffe4b0 : 0xfff5e0)));
    sunKeyLight.intensity = biome === 'city' ? 1.2 : (biome === 'desert' ? 2.5 : 2.35);
    rimLight.color.setHex(biome === 'city' ? 0xff007f : 0x93c5fd);
    rimLight.intensity = biome === 'city' ? 0.95 : 0.72;
    asphaltMat.roughness = biome === 'snow' ? 0.56 : 0.82;
    asphaltMat.metalness = biome === 'snow' ? 0.10 : 0.05;
    asphaltMat.color.setHex(0xffffff);
    terrainMat.color.setHex(0xffffff);
    groundGlowMat.color.setHex(biome === 'city' ? 0x00f5d4 : 0xffcc70);
    groundGlowMat.opacity = biome === 'city' ? 0.30 : 0.10;
    wetStreakMat.opacity = 0.0;
    bulbMat.color.setHex(biome === 'city' ? 0xa5f3fc : 0xfff1cc);
    for (let i = 0; i < lampHalos.length; i++) lampHalos[i].material.userData.baseOpacity = biome === 'city' ? 0.68 : 0.24;
    rainSystem.visible = false;
    audio.updateRain(false);
    setPlayerHeadlightIntensity(biome === 'city' ? 26 : 12, biome === 'city' ? 12 : 5);
    for (let i = 0; i < trafficPool.length; i++) {
      trafficPool[i].headHalos.forEach((h: THREE.Sprite) => { h.visible = biome === 'city'; });
    }
  }
  applyGraphicsQuality();
}

function getPlayerBikeStats() {
  const u = playerData.upgrades;
  const baseMaxKmh = 210 + (u.topSpeed - 1) * 8;   // 210 -> 282 km/h
  const nitroMaxKmh = baseMaxKmh + 64;             // 274 -> 346 km/h
  const steerSpeed = 7.8 + (u.mobility - 1) * 0.48; // 7.8 -> 12.12 m/s
  const steerDamp = 10.5 + (u.mobility - 1) * 0.85;
  const leanDamp = 9.0 + (u.mobility - 1) * 0.75;
  const brakeDecel = 40 + (u.brake - 1) * 5.0;     // 40 -> 85 m/s^2
  return {
    baseMaxSpeed: baseMaxKmh / 3.6,
    nitroMaxSpeed: nitroMaxKmh / 3.6,
    baseMaxKmh,
    nitroMaxKmh,
    steerSpeed,
    steerDamp,
    leanDamp,
    brakeDecel,
  };
}

function getUpgradeCost(currentLvl: number) {
  return Math.ceil(currentLvl / 2);
}

const game = {
  phase: 'lobby', // 'lobby' | 'countdown' | 'racing' | 'finished'
  paused: false,
  activeMode: 'ranked', // 'ranked' | 'classic' | 'room'
  activeBiome: 'nature',
  activeWeather: 'sunset',
  lapDistance: DEFAULT_RACE_DISTANCE,
  totalLaps: 1,
  totalRaceDistance: DEFAULT_RACE_DISTANCE,
  currentLap: 1,
  lastBannerLap: 1,
  countdownTimer: 0,
  lastCountdownTick: 0,
  cameraMode: 'chase', // 'chase' | 'cockpit'
  lobbyAngle: 0.55,
  distance: 0,
  speed: 0,
  topSpeedKmh: 0,
  playerX: LANE_CENTERS[2],
  steerVel: 0,
  leanAngle: 0,
  pitchAngle: 0,
  suspOffsetY: 0,
  curveStrength: 0,
  nitro: 100,
  score: 0,
  nearMissCount: 0,
  crashCount: 0,
  elapsedTime: 0,
  shakeTrauma: 0,
  invulnTimer: 0,
  isCrashed: false,
  crashHitStop: 0,
  crashHoldTimer: 0,
  crashTilt: 0,
  crashYaw: 0,
  crashYawTarget: 0,
  crashSkidSpeed: 0,
  crashDir: 1,
  bikeYaw: 0,
  camRoll: 0,
  visorCrackTimer: 0,
  wheelRot: 0,
  playerFinishTime: 0,
  liveRank: 1,
  lightningTimer: 6.5,
  lightningFlash: 0,
  hornCooldown: 0,
  lastGear: 1,
  mistTimer: 0,
};

const input = {
  up: false,
  down: false,
  left: false,
  right: false,
  boost: false,
};

const isTouchDevice = 'ontouchstart' in window || (navigator.maxTouchPoints && navigator.maxTouchPoints > 0);
let touchControlsVisible = Boolean(isTouchDevice);

// Speed-lines 2D canvas setup
const speedLinesCanvas = document.getElementById('speed-lines-canvas') as HTMLCanvasElement;
const speedLinesCtx = speedLinesCanvas.getContext('2d')!;
const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function resizeSpeedLinesCanvas() {
  speedLinesCanvas.width = window.innerWidth;
  speedLinesCanvas.height = window.innerHeight;
}
resizeSpeedLinesCanvas();

function drawSpeedLines(speedRatio: number, isBoosting: boolean) {
  const w = speedLinesCanvas.width;
  const h = speedLinesCanvas.height;
  speedLinesCtx.clearRect(0, 0, w, h);
  if (prefersReducedMotion || game.phase !== 'racing') return;
  const intensity = isBoosting ? 1.0 : Math.max(0, (speedRatio - 0.62) / 0.38) * 0.6;
  if (intensity <= 0.04) return;

  const cx = w * 0.5;
  const cy = h * 0.48;
  const maxR = Math.hypot(cx, cy);
  const count = isBoosting ? 36 : 20;
  speedLinesCtx.lineCap = 'round';
  for (let i = 0; i < count; i++) {
    const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.08;
    const inner = maxR * (0.62 + Math.random() * 0.16);
    const outer = maxR * (0.92 + Math.random() * 0.14);
    speedLinesCtx.strokeStyle = isBoosting
      ? `rgba(103, 232, 249, ${(0.24 + Math.random() * 0.35) * intensity})`
      : `rgba(248, 250, 252, ${(0.14 + Math.random() * 0.2) * intensity})`;
    speedLinesCtx.lineWidth = isBoosting ? 2.2 : 1.4;
    speedLinesCtx.beginPath();
    speedLinesCtx.moveTo(cx + Math.cos(ang) * inner, cy + Math.sin(ang) * inner);
    speedLinesCtx.lineTo(cx + Math.cos(ang) * outer, cy + Math.sin(ang) * outer);
    speedLinesCtx.stroke();
  }
}

// DOM references
const elRank = document.getElementById('hud-rank')!;
const elHudLevel = document.getElementById('hud-level')!;
const elScore = document.getElementById('hud-score')!;
const elNearMisses = document.getElementById('hud-near-misses')!;
const elDistance = document.getElementById('hud-distance')!;
const elTimer = document.getElementById('hud-timer')!;
const elProgressFill = document.getElementById('hud-progress-fill')!;
const elDotPlayer = document.getElementById('dot-player')!;
const elBotDots: HTMLElement[] = [
  document.getElementById('dot-bot-0')!,
  document.getElementById('dot-bot-1')!,
  document.getElementById('dot-bot-2')!,
];
const elSpeed = document.getElementById('hud-speed')!;
const elGear = document.getElementById('hud-gear')!;
const elRpmFill = document.getElementById('hud-rpm-fill')!;
const elNitroPct = document.getElementById('hud-nitro-pct')!;
const elNitroFill = document.getElementById('hud-nitro-fill')!;
const elNearMissLayer = document.getElementById('near-miss-layer')!;
const elCrashVignette = document.getElementById('crash-vignette')!;
const elNitroVignette = document.getElementById('nitro-vignette')!;
const elTouchControls = document.getElementById('touch-controls')!;
const elHudBottom = document.getElementById('hud-bottom')!;
const elCamToggle = document.getElementById('btn-cam-toggle')!;
const elHornBtn = document.getElementById('btn-horn')!;
const elPauseBtn = document.getElementById('btn-pause')!;
const elTouchToggle = document.getElementById('btn-touch-toggle')!;
const elSoundToggle = document.getElementById('btn-sound-toggle')!;
const elLobbySound = document.getElementById('btn-lobby-sound')!;
const elLobbyOverlay = document.getElementById('lobby-overlay')!;
// Hide Lobby initially so Stage 1 (splash) -> Stage 2 (auth) ALWAYS precedes Stage 3 (lobby)!
elLobbyOverlay.classList.add('hidden');
const elFinishModal = document.getElementById('finish-modal')!;
const elStoreModal = document.getElementById('store-modal')!;
const elVaultModal = document.getElementById('vault-modal')!;
const elEventsModal = document.getElementById('events-modal')!;
const elGarageModal = document.getElementById('garage-modal')!;
const elLevelUpModal = document.getElementById('levelup-modal')!;
const elPauseModal = document.getElementById('pause-modal')!;
const elExitConfirmModal = document.getElementById('exit-confirm-modal')!;
const elCountdownOverlay = document.getElementById('countdown-overlay')!;
const elCountdownText = document.getElementById('countdown-text')!;
const elLightningFlash = document.getElementById('lightning-flash')!;
const elPauseKicker = elPauseModal.querySelector('.modal-kicker')!;
const elPauseTitle = elPauseModal.querySelector('.modal-title')!;
const elBtnResumeRace = document.getElementById('btn-resume-race')!;
const elBtnRestartPaused = document.getElementById('btn-restart-paused')!;
const elBtnExitLobby = document.getElementById('btn-exit-lobby')!;
let garageReturnTarget: any = elLobbyOverlay;
let activeStoreTab = 'skins';
let activeVaultTab = 'skins';
let settingsOpenedFromLobby = false;

// Sync saved audio settings immediately
audio.masterVolume = playerData.settings.volume / 100;
audio.engineEnabled = playerData.settings.engineSfx;

// Declare steering mode & overlay refs BEFORE syncTouchVisibility() to prevent TDZ ReferenceError!
let steerMode: 'buttons' | 'tilt' = (playerData.settings as any).steerMode === 'tilt' ? 'tilt' : 'buttons';
let tiltSteerValue = 0; // -1..+1 smoothed gyroscope steering
let tiltListening = false;
const elVisorCrackOverlay = document.getElementById('visor-crack-overlay')!;
const elRpmArc = document.getElementById('hud-rpm-arc') as unknown as SVGPathElement | null;
const elRpmPct = document.getElementById('hud-rpm-pct');

function syncTouchVisibility() {
  const active = touchControlsVisible && game.phase === 'racing' && !game.paused;
  elTouchControls.classList.toggle('visible', active);
  elTouchControls.classList.toggle('tilt-mode', steerMode === 'tilt');
  elHudBottom.classList.toggle('touch-active', touchControlsVisible);
  elTouchToggle.classList.toggle('active', touchControlsVisible);
}
syncTouchVisibility();

function toggleCameraMode() {
  game.cameraMode = game.cameraMode === 'chase' ? 'cockpit' : 'chase';
  elCamToggle.textContent = game.cameraMode === 'cockpit' ? '1ST' : 'CAM';
  elCamToggle.classList.toggle('active', game.cameraMode === 'cockpit');
}
elCamToggle.addEventListener('click', toggleCameraMode);

// Full Screen + Landscape Orientation Lock Toggle for Mobile Phones
const elFullscreenBtn = document.getElementById('btn-fullscreen-toggle');
if (elFullscreenBtn) {
  elFullscreenBtn.addEventListener('click', () => {
    try {
      if (!document.fullscreenElement) {
        const req = document.documentElement.requestFullscreen?.();
        if (req && typeof req.then === 'function') {
          req.then(() => {
            const orient = (screen as unknown as { orientation?: { lock?: (m: string) => Promise<void> } }).orientation;
            orient?.lock?.('landscape').catch(() => {});
          }).catch(() => {});
        }
        elFullscreenBtn.textContent = 'EXIT';
      } else {
        document.exitFullscreen?.().catch(() => {});
        elFullscreenBtn.textContent = 'FULL';
      }
    } catch {}
  });
}

// Quick Tilt / Touch steering toggle right on compact mobile HUD
const elTiltQuickBtn = document.getElementById('btn-tilt-quick');
if (elTiltQuickBtn) {
  elTiltQuickBtn.addEventListener('click', () => {
    steerMode = steerMode === 'tilt' ? 'buttons' : 'tilt';
    (playerData.settings as any).steerMode = steerMode;
    if (steerMode === 'tilt') enableTiltListener();
    savePlayerData();
    syncSettingsUI();
    syncTouchVisibility();
    elTiltQuickBtn.textContent = steerMode === 'tilt' ? 'TILT' : 'KEYS';
    elTiltQuickBtn.classList.toggle('active', steerMode === 'tilt');
  });
}

elTouchToggle.addEventListener('click', () => {
  touchControlsVisible = !touchControlsVisible;
  syncTouchVisibility();
});

function toggleSound() {
  audio.init();
  audio.enabled = !audio.enabled;
  audio.syncMaster();
  audio.updateRain(game.activeWeather === 'rain' && (game.phase === 'racing' || game.phase === 'countdown') && !game.paused);
  const label = audio.enabled ? 'Sound On' : 'Sound Off';
  elSoundToggle.textContent = label;
  elLobbySound.title = label;
  elLobbySound.setAttribute('aria-label', label);
  elLobbySound.setAttribute('aria-pressed', String(audio.enabled));
  elLobbySound.style.opacity = audio.enabled ? '1' : '0.45';
}
elSoundToggle.addEventListener('click', toggleSound);
elLobbySound.addEventListener('click', toggleSound);

// Settings UI bindings (Master Volume, Engine SFX, Graphics Quality, Steering Sensitivity)
const elSetVol = document.getElementById('setting-volume') as HTMLInputElement;
const elSetVolVal = document.getElementById('setting-volume-val')!;
const elSetSens = document.getElementById('setting-sensitivity') as HTMLInputElement;
const elSetSensVal = document.getElementById('setting-sensitivity-val')!;
const elSetEngineBtns = document.querySelectorAll('#setting-engine-toggle .seg-btn');
const elSetGfxBtns = document.querySelectorAll('#setting-graphics-toggle .seg-btn');
const elSetSteerModeBtns = document.querySelectorAll('#setting-steer-mode-toggle .seg-btn');

function handleDeviceOrientation(e: DeviceOrientationEvent) {
  if (steerMode !== 'tilt' || game.phase !== 'racing' || game.paused) {
    tiltSteerValue = 0;
    return;
  }
  const rawGamma = typeof e.gamma === 'number' ? e.gamma : 0;
  // Deadzone 2.5 deg, full lock around 22 deg
  const dead = 2.5;
  let norm = 0;
  if (Math.abs(rawGamma) > dead) {
    norm = (rawGamma - Math.sign(rawGamma) * dead) / 20;
  }
  const clamped = Math.max(-1, Math.min(1, norm));
  tiltSteerValue = tiltSteerValue * 0.72 + clamped * 0.28;
}

function enableTiltListener() {
  if (tiltListening) return;
  const doEvt = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
  if (typeof doEvt !== 'undefined' && typeof doEvt.requestPermission === 'function') {
    doEvt.requestPermission()
      .then((res) => {
        if (res === 'granted') {
          window.addEventListener('deviceorientation', handleDeviceOrientation, winSig);
          tiltListening = true;
        } else {
          steerMode = 'buttons';
          (playerData.settings as any).steerMode = 'buttons';
          savePlayerData();
          syncSettingsUI();
          syncTouchVisibility();
        }
      })
      .catch(() => {
        steerMode = 'buttons';
        (playerData.settings as any).steerMode = 'buttons';
        syncSettingsUI();
        syncTouchVisibility();
      });
  } else if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
    window.addEventListener('deviceorientation', handleDeviceOrientation, winSig);
    tiltListening = true;
  }
}

function syncSettingsUI() {
  elSetVol.value = String(playerData.settings.volume);
  elSetVolVal.textContent = `${playerData.settings.volume}%`;
  elSetSens.value = String(playerData.settings.sensitivity);
  elSetSensVal.textContent = `${(playerData.settings.sensitivity / 100).toFixed(1)}x`;
  elSetEngineBtns.forEach((b) => {
    b.classList.toggle('active', (b.getAttribute('data-val') === 'on') === playerData.settings.engineSfx);
  });
  elSetGfxBtns.forEach((b) => {
    const val = b.getAttribute('data-val');
    b.classList.toggle('active', val === playerData.settings.graphics || (val === 'smooth' && playerData.settings.graphics === 'medium'));
  });
  elSetSteerModeBtns.forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-val') === steerMode);
  });
}
syncSettingsUI();

elSetSteerModeBtns.forEach((b) => {
  b.addEventListener('click', () => {
    const val = b.getAttribute('data-val') === 'tilt' ? 'tilt' : 'buttons';
    steerMode = val;
    (playerData.settings as any).steerMode = val;
    if (val === 'tilt') enableTiltListener();
    syncSettingsUI();
    syncTouchVisibility();
    savePlayerData();
  });
});

// Global crisp motorsport UI hover/click SFX
document.addEventListener('pointerover', (e) => {
  const t = e.target as HTMLElement | null;
  if (t && t.closest('.btn-hud, .btn-primary, .btn-secondary, .btn-danger, .mode-btn, .biome-chip, .weather-btn, .seg-btn')) {
    audio.playUiHover();
  }
});
document.addEventListener('pointerdown', (e) => {
  const t = e.target as HTMLElement | null;
  if (t && t.closest('.btn-hud, .btn-primary, .btn-secondary, .btn-danger, .mode-btn, .biome-chip, .weather-btn, .seg-btn, .touch-btn')) {
    audio.init();
    audio.playUiClick();
  }
});

elSetVol.addEventListener('input', () => {
  playerData.settings.volume = Number(elSetVol.value);
  audio.masterVolume = playerData.settings.volume / 100;
  audio.syncMaster();
  elSetVolVal.textContent = `${playerData.settings.volume}%`;
  savePlayerData();
});
elSetSens.addEventListener('input', () => {
  playerData.settings.sensitivity = Number(elSetSens.value);
  elSetSensVal.textContent = `${(playerData.settings.sensitivity / 100).toFixed(1)}x`;
  savePlayerData();
});
elSetEngineBtns.forEach((b) => {
  b.addEventListener('click', () => {
    playerData.settings.engineSfx = b.getAttribute('data-val') === 'on';
    audio.engineEnabled = playerData.settings.engineSfx;
    syncSettingsUI();
    savePlayerData();
  });
});
elSetGfxBtns.forEach((b) => {
  b.addEventListener('click', () => {
    playerData.settings.graphics = b.getAttribute('data-val') === 'smooth' ? 'smooth' : 'high';
    applyMapPreset(game.activeWeather, game.activeBiome);
    syncSettingsUI();
    savePlayerData();
  });
});

// Pause / Resume / Lobby Settings / Exit Confirmation
const elBtnSettingsLogout = document.getElementById('btn-settings-logout');
function setPauseModalMode(fromLobby: boolean) {
  settingsOpenedFromLobby = fromLobby;
  if (fromLobby) {
    elPauseKicker.textContent = 'ASPHALT SQUAD RACES · SETTINGS';
    elPauseTitle.textContent = 'Settings';
    elBtnResumeRace.textContent = 'DONE';
    elBtnRestartPaused.classList.add('hidden');
    elBtnExitLobby.classList.add('hidden');
    elBtnSettingsLogout?.classList.remove('hidden');
  } else {
    elPauseKicker.textContent = 'ASPHALT SQUAD RACES · PAUSED';
    elPauseTitle.textContent = 'Race Paused';
    elBtnResumeRace.textContent = 'RESUME RACE';
    elBtnRestartPaused.classList.remove('hidden');
    elBtnExitLobby.classList.remove('hidden');
    elBtnSettingsLogout?.classList.add('hidden');
  }
}
function pauseRace() {
  if (game.phase !== 'racing' && game.phase !== 'countdown') return;
  if (game.paused) return;
  game.paused = true;
  setPauseModalMode(false);
  elPauseModal.classList.remove('hidden');
  audio.updateEngine(0, false, false, 0.016);
  audio.updateRain(false);
  syncSettingsUI();
  syncTouchVisibility();
}
function resumeRace() {
  if (settingsOpenedFromLobby) {
    settingsOpenedFromLobby = false;
    elPauseModal.classList.add('hidden');
    return;
  }
  if (!game.paused) return;
  game.paused = false;
  elPauseModal.classList.add('hidden');
  elExitConfirmModal.classList.add('hidden');
  audio.updateRain(game.activeWeather === 'rain' && (game.phase === 'racing' || game.phase === 'countdown'));
  syncTouchVisibility();
}
elPauseBtn.addEventListener('click', pauseRace);
document.getElementById('btn-lobby-settings')!.addEventListener('click', () => {
  setPauseModalMode(true);
  syncSettingsUI();
  elPauseModal.classList.remove('hidden');
});
elBtnResumeRace.addEventListener('click', resumeRace);
document.getElementById('btn-restart-paused')!.addEventListener('click', () => {
  game.paused = false;
  elPauseModal.classList.add('hidden');
  elExitConfirmModal.classList.add('hidden');
  startOrRestartRace();
});
document.getElementById('btn-exit-lobby')!.addEventListener('click', () => {
  elExitConfirmModal.classList.remove('hidden');
});
document.getElementById('btn-cancel-exit')!.addEventListener('click', () => {
  elExitConfirmModal.classList.add('hidden');
});
document.getElementById('btn-confirm-exit')!.addEventListener('click', () => {
  elExitConfirmModal.classList.add('hidden');
  elPauseModal.classList.add('hidden');
  returnToLobby();
});

// Smart Bike Horn: plays dual-tone horn & prompts nearby vehicles ahead to blink and yield lane
function triggerHorn() {
  if (game.phase !== 'racing' || game.paused) return;
  if (game.hornCooldown > 0) return;
  audio.init();
  audio.playHorn();
  game.hornCooldown = 0.45;
  elHornBtn.classList.add('honking');
  setTimeout(() => { elHornBtn.classList.remove('honking'); }, 220);

  const playerLane = Math.max(0, Math.min(3, Math.round((game.playerX + 5.4) / 3.6)));
  for (let i = 0; i < trafficPool.length; i++) {
    const v = trafficPool[i];
    if (!v.active || v.changingLane) continue;
    const distAhead = v.trackDist - game.distance;
    if (distAhead > 10 && distAhead < 95 && Math.abs(v.x - game.playerX) < 3.1) {
      const tryOrder = v.lane === 0 ? [1] : (v.lane === 3 ? [2] : (v.x >= game.playerX ? [v.lane + 1, v.lane - 1] : [v.lane - 1, v.lane + 1]));
      for (let t = 0; t < tryOrder.length; t++) {
        const candidate = tryOrder[t];
        if (candidate < 0 || candidate > 3 || candidate === playerLane) continue;
        let clear = true;
        for (let j = 0; j < trafficPool.length; j++) {
          if (j === i || !trafficPool[j].active) continue;
          const o = trafficPool[j];
          if ((o.lane === candidate || o.targetLane === candidate) && Math.abs(o.trackDist - v.trackDist) < 16) {
            clear = false;
            break;
          }
        }
        if (clear) {
          v.targetLane = candidate;
          v.indicatorDir = candidate > v.lane ? 1 : -1;
          v.indicatorTimer = 0.35; // Quick courtesy flash before yielding
          v.changingLane = true;
          break;
        }
      }
    }
  }
}
elHornBtn.addEventListener('click', triggerHorn);

function formatTime(sec: number) {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = rem < 10 ? '0' + rem.toFixed(1) : rem.toFixed(1);
  return `${mm}:${ss}`;
}

function formatOrdinal(pos: number) {
  if (pos === 1) return '1st';
  if (pos === 2) return '2nd';
  if (pos === 3) return '3rd';
  return `${pos}th`;
}

function countReadyEvents() {
  let ready = 0;
  EVENTS_CONFIG.forEach((ev) => {
    if (!playerData.claimedEvents.includes(ev.id) && ev.progress(playerData) >= ev.target) {
      ready++;
    }
  });
  return ready;
}

function syncProfileUI() {
  const isMax = playerData.level >= 100;
  const needed = xpNeededForLevel(playerData.level);
  const xpPct = isMax ? 100 : Math.min(100, (playerData.xp / needed) * 100);
  const xpStr = isMax ? 'MAX LEVEL' : `${playerData.xp} / ${needed} XP`;
  const tier = getRankTier(playerData.level);
  const skin = BIKE_SKINS.find((s) => s.id === playerData.equippedSkin) || BIKE_SKINS[0];

  const scaledDist = getLevelRaceDistance(playerData.level);
  const unlimActive = isUnlimitedRoomActive();
  const unlimRem = Math.max(0, (playerData.unlimitedRoomUntil || 0) - Date.now());
  const cardLabel = unlimActive ? `UNLIM ${formatCountdownMs(unlimRem)}` : `${playerData.roomCards} ${playerData.roomCards === 1 ? 'Card' : 'Cards'}`;

  elHudLevel.textContent = `LVL ${playerData.level}`;

  // Lobby Top Bar & Squad Self Slot
  document.getElementById('lobby-player-name')!.textContent = playerData.playerName;
  document.getElementById('lobby-player-id')!.textContent = `ID: ${playerData.playerId}`;
  document.getElementById('lobby-level')!.textContent = `LVL ${playerData.level}${isMax ? ' MAX' : ''}`;
  document.getElementById('lobby-rp')!.textContent = `${(playerData.rankPoints || 0).toLocaleString()} RP`;
  document.getElementById('lobby-xp-text')!.textContent = xpStr;
  document.getElementById('lobby-xp-fill')!.style.width = `${xpPct}%`;
  document.getElementById('lobby-coins')!.textContent = `${playerData.coins.toLocaleString()} Gold`;
  document.getElementById('lobby-tokens')!.textContent = `${playerData.tokens} ${playerData.tokens === 1 ? 'Token' : 'Tokens'}`;
  document.getElementById('lobby-brand-sub')!.textContent = `UPDATE 3B · ${scaledDist.toLocaleString()}M HIGHWAY`;
  document.getElementById('lobby-dist-badge')!.textContent = `${scaledDist.toLocaleString()}m`;

  const elLobbyCards = document.getElementById('lobby-room-cards')!;
  elLobbyCards.textContent = cardLabel;
  elLobbyCards.classList.toggle('unlimited', unlimActive);
  document.getElementById('room-nav-badge')!.textContent = unlimActive ? 'UNLIMITED' : `${playerData.roomCards} ${playerData.roomCards === 1 ? 'Card' : 'Cards'}`;

  document.getElementById('lobby-tier-name')!.textContent = tier.name.toUpperCase();
  document.getElementById('lobby-tier-name')!.style.color = tier.color;
  document.getElementById('lobby-tier-badge')!.style.borderColor = tier.color;
  document.getElementById('squad-self-name')!.textContent = playerData.playerName;
  document.getElementById('squad-self-tier')!.textContent = tier.name;
  document.getElementById('squad-self-swatch')!.style.background = skin.swatch;

  const ownedTotal = playerData.ownedSkins.length + playerData.ownedSuits.length;
  document.getElementById('store-owned-badge')!.textContent = `${ownedTotal}/${BIKE_SKINS.length + RACER_SUITS.length}`;
  document.getElementById('vault-owned-badge')!.textContent = `${ownedTotal} Owned`;
  document.getElementById('garage-tokens-badge')!.textContent = `${playerData.tokens} ${playerData.tokens === 1 ? 'Token' : 'Tokens'}`;
  const readyCount = countReadyEvents();
  const evBadge = document.getElementById('events-ready-badge')!;
  evBadge.textContent = readyCount > 0 ? `${readyCount} Claim` : 'View';

  // Free Fire-style Ranked Button on Left Sidebar
  const rpNow = playerData.rankPoints || 0;
  const readyRankRewards = countReadyRankRewards();
  const elRankedCrest = document.getElementById('ranked-nav-crest');
  if (elRankedCrest) elRankedCrest.innerHTML = createRankCrestSvg(tier, 24);
  const elRankedSub = document.getElementById('ranked-nav-sub');
  if (elRankedSub) elRankedSub.textContent = `${tier.name} · ${rpNow.toLocaleString()} RP`;
  const elRankedBadge = document.getElementById('ranked-nav-badge');
  if (elRankedBadge) elRankedBadge.textContent = readyRankRewards > 0 ? `${readyRankRewards} Claim` : tier.name.toUpperCase();

  document.getElementById('store-coins')!.textContent = `${playerData.coins.toLocaleString()} Gold`;

  ['finish', 'garage'].forEach((prefix) => {
    document.getElementById(`${prefix}-level`)!.textContent = `Level ${playerData.level}${isMax ? ' (Max)' : ''}`;
    document.getElementById(`${prefix}-coins`)!.textContent = `${playerData.coins.toLocaleString()} Coins`;
    document.getElementById(`${prefix}-tokens`)!.textContent = `${playerData.tokens} ${playerData.tokens === 1 ? 'Token' : 'Tokens'}`;
    document.getElementById(`${prefix}-xp-text`)!.textContent = xpStr;
    document.getElementById(`${prefix}-xp-fill`)!.style.width = `${xpPct}%`;
  });

  document.getElementById('btn-open-garage-finish')!.textContent = `Garage (${playerData.tokens})`;

  // Ranked vs Classic mode toggle & map/weather selectors
  const isRanked = playerData.selectedMode !== 'classic';
  document.querySelectorAll('#mode-toggle .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-mode') === (isRanked ? 'ranked' : 'classic'));
  });
  document.getElementById('ranked-map-note')!.classList.toggle('hidden', !isRanked);
  document.getElementById('classic-map-selectors')!.classList.toggle('hidden', isRanked);
  const startBtn = document.getElementById('btn-start')!;
  startBtn.textContent = isRanked ? 'START RANKED' : 'START CLASSIC';
  startBtn.classList.toggle('is-classic', !isRanked);

  document.querySelectorAll('#biome-options .biome-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-biome') === playerData.selectedBiome);
  });
  document.querySelectorAll('#weather-options .weather-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-weather') === playerData.selectedWeather);
  });
}

// Player Name inline edit
const elNameText = document.getElementById('lobby-player-name')!;
const elNameInput = document.getElementById('lobby-name-input') as HTMLInputElement;
const elEditNameBtn = document.getElementById('btn-edit-name')!;
function commitNameEdit() {
  const clean = elNameInput.value.trim().slice(0, 14);
  if (clean) {
    playerData.playerName = clean;
    savePlayerData();
  }
  elNameInput.classList.add('hidden');
  elNameText.classList.remove('hidden');
  elEditNameBtn.textContent = 'Edit';
  syncProfileUI();
}
elEditNameBtn.addEventListener('click', () => {
  if (elNameInput.classList.contains('hidden')) {
    elNameInput.value = playerData.playerName;
    elNameText.classList.add('hidden');
    elNameInput.classList.remove('hidden');
    elEditNameBtn.textContent = 'Save';
    elNameInput.focus();
    elNameInput.select();
  } else {
    commitNameEdit();
  }
});
elNameInput.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.code === 'Enter') { e.preventDefault(); commitNameEdit(); }
  if (e.code === 'Escape') {
    elNameInput.classList.add('hidden');
    elNameText.classList.remove('hidden');
    elEditNameBtn.textContent = 'Edit';
  }
});

// Room Code Invite Friend copy button (shared between Lobby & Custom Room modal)
let roomCode = generateRoomCode();
function syncRoomCodeDisplays() {
  const lobbyEl = document.getElementById('lobby-room-code');
  if (lobbyEl) lobbyEl.textContent = roomCode;
  const activeEl = document.getElementById('lobby-active-room-code');
  if (activeEl) activeEl.textContent = roomCode;
}
syncRoomCodeDisplays();
const btnCopyRoom = document.getElementById('btn-copy-room')!;
const elLobbySquadNote = document.getElementById('lobby-squad-note')!;
let inviteNoteTimer: number | null = null;
function copyLobbyRoomCode() {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(roomCode).catch(() => {});
  }
  btnCopyRoom.textContent = 'Copied!';
  if (elLobbySquadNote) {
    elLobbySquadNote.textContent = `Room Code ${roomCode} copied — share with friends!`;
  }
  if (inviteNoteTimer) clearTimeout(inviteNoteTimer);
  inviteNoteTimer = window.setTimeout(() => {
    btnCopyRoom.textContent = 'Copy Code';
    if (elLobbySquadNote) {
      elLobbySquadNote.textContent = 'Empty slots auto-fill with level-scaled AI bots.';
    }
  }, 2000);
}
btnCopyRoom.addEventListener('click', copyLobbyRoomCode);
document.querySelectorAll('[data-invite-slot]').forEach((slot) => {
  slot.addEventListener('click', copyLobbyRoomCode);
  slot.addEventListener('keydown', (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.code === 'Enter' || ke.code === 'Space') {
      e.preventDefault();
      copyLobbyRoomCode();
    }
  });
});

// Ranked / Classic Mode Toggle & Classic 4-Biome + Weather Selectors
document.querySelectorAll('#mode-toggle .mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    playerData.selectedMode = btn.getAttribute('data-mode') === 'classic' ? 'classic' : 'ranked';
    savePlayerData();
    syncProfileUI();
  });
});
document.querySelectorAll('#biome-options .biome-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    playerData.selectedBiome = btn.getAttribute('data-biome') || 'nature';
    savePlayerData();
    syncProfileUI();
  });
});
document.querySelectorAll('#weather-options .weather-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    playerData.selectedWeather = btn.getAttribute('data-weather') || 'sunset';
    savePlayerData();
    syncProfileUI();
  });
});

// Free Fire-Style Create / Join / Invite Room Match Modal + Local Multi-Tab Sync (BroadcastChannel)
const elRoomModal = document.getElementById('room-modal')!;
const elRoomTabs = document.getElementById('room-tabs')!;
const elRoomViewCreate = document.getElementById('room-view-create')!;
const elRoomViewJoin = document.getElementById('room-view-join')!;
const elRoomViewLobby = document.getElementById('room-view-lobby')!;
const elRoomHeading = document.getElementById('room-modal-heading')!;
const elRoomJoinInput = document.getElementById('room-join-code-input') as HTMLInputElement;
const elRoomJoinMsg = document.getElementById('room-join-msg')!;
const elRoomLobbyMsg = document.getElementById('room-lobby-msg')!;
const elRoomToast = document.getElementById('room-toast')!;
const elRoomAutoFillToggle = document.getElementById('room-autofill-toggle') as HTMLInputElement;
const elBtnRoomReady = document.getElementById('btn-room-ready-toggle') as HTMLButtonElement;
const elBtnStartRoom = document.getElementById('btn-start-room') as HTMLButtonElement;

let roomDraftBiome = playerData.selectedBiome;
let roomDraftWeather = playerData.selectedWeather;
let roomDraftLaps = 2;
let roomActiveTab: 'create' | 'join' = 'create';
let roomInLobby = false;
let roomToastTimer: number | null = null;
const localRoomPlayerId = makeLocalPlayerId();
const roomSync = new RoomSyncSession();

const BOT_SLOT_NAMES = ['BOT_ARJUN', 'BOT_VIKRAM', 'BOT_ROHAN'];
const BOT_SLOT_SWATCHES = ['#06b6d4', '#10b981', '#a855f7'];

function showRoomToast(text: string): void {
  elRoomToast.textContent = text;
  elRoomToast.classList.add('show');
  if (roomToastTimer) clearTimeout(roomToastTimer);
  roomToastTimer = window.setTimeout(() => {
    elRoomToast.classList.remove('show');
  }, 2200);
}

function getLocalRoomProfile() {
  const skin = BIKE_SKINS.find((s) => s.id === playerData.equippedSkin) || BIKE_SKINS[0];
  return {
    id: currentFirebaseUser ? currentFirebaseUser.uid : localRoomPlayerId,
    name: playerData.playerName,
    photoURL: currentFirebaseUser?.photoURL ?? null,
    swatch: skin.swatch,
    bike: playerData.equippedSkin || 'kawasaki_green',
  };
}

function setRoomView(view: 'create' | 'join' | 'lobby'): void {
  roomInLobby = view === 'lobby';
  if (view === 'create' || view === 'join') roomActiveTab = view;
  elRoomTabs.classList.toggle('hidden', roomInLobby);
  document.getElementById('tab-room-create')!.classList.toggle('active', roomActiveTab === 'create');
  document.getElementById('tab-room-join')!.classList.toggle('active', roomActiveTab === 'join');
  elRoomViewCreate.classList.toggle('hidden', view !== 'create');
  elRoomViewJoin.classList.toggle('hidden', view !== 'join');
  elRoomViewLobby.classList.toggle('hidden', view !== 'lobby');
  elRoomHeading.textContent = view === 'lobby' ? 'Room Waiting Lobby' : (view === 'join' ? 'Join Room Match' : 'Create Room Match');
}

function renderRoomWaitingLobby(state: RoomState): void {
  roomCode = state.code;
  syncRoomCodeDisplays();
  const isHost = roomSync.isHostPlayer();
  const biomeShort = getBiomeInfo(state.biome).short;
  document.getElementById('room-lobby-settings-summary')!.textContent =
    `${biomeShort} · ${state.weather.toUpperCase()} · ${state.laps} ${state.laps === 1 ? 'LAP' : 'LAPS'}`;
  document.getElementById('room-lobby-role-label')!.textContent = isHost ? 'HOST' : 'PLAYER';

  elRoomAutoFillToggle.checked = state.autoFillBots;
  elRoomAutoFillToggle.disabled = !isHost;

  const slotsEl = document.getElementById('room-lobby-slots')!;
  slotsEl.innerHTML = '';

  for (let i = 0; i < 4; i++) {
    const p = state.players[i];
    const slot = document.createElement('div');
    if (p) {
      const isSelf = p.id === localRoomPlayerId;
      slot.className = `squad-slot${isSelf ? ' is-self' : ''}`;
      const badgeCls = p.isHost ? 'host' : (p.ready ? 'ready' : 'waiting');
      const badgeText = p.isHost ? 'HOST' : (p.ready ? 'READY' : 'NOT READY');
      slot.innerHTML = `
        <div class="squad-slot-left">
          <span class="legend-swatch" style="background:${p.swatch};"></span>
          <span class="squad-slot-name">${p.name}${isSelf ? ' (YOU)' : ''}</span>
        </div>
        <span class="room-slot-status ${badgeCls}">${badgeText}</span>
      `;
    } else if (state.autoFillBots) {
      const bIdx = Math.max(0, (i - 1) % BOT_SLOT_NAMES.length);
      slot.className = 'squad-slot';
      slot.innerHTML = `
        <div class="squad-slot-left">
          <span class="legend-swatch" style="background:${BOT_SLOT_SWATCHES[bIdx]};"></span>
          <span class="squad-slot-name">${BOT_SLOT_NAMES[bIdx]}</span>
        </div>
        <span class="room-slot-status bot">AUTO-FILL AI</span>
      `;
    } else {
      slot.className = 'squad-slot';
      slot.innerHTML = `
        <div class="squad-slot-left">
          <span class="legend-swatch" style="background:#334155;"></span>
          <span class="squad-slot-name" style="color:#64748b;">Open Teammate Slot</span>
        </div>
        <span class="room-slot-status bot">WAITING</span>
      `;
    }
    slotsEl.appendChild(slot);
  }

  // Host gets START MATCH; joined players get READY toggle & wait status
  elBtnRoomReady.classList.toggle('hidden', isHost);
  if (!isHost) {
    const me = state.players.find((p) => p.id === localRoomPlayerId);
    const isReady = Boolean(me && me.ready);
    elBtnRoomReady.textContent = isReady ? 'CANCEL READY' : 'READY';
    elBtnRoomReady.style.background = isReady ? 'rgba(0, 230, 57, 0.22)' : 'transparent';
    elBtnStartRoom.classList.add('hidden');
    elRoomLobbyMsg.textContent = state.hostId
      ? (isReady ? 'Ready! Waiting for Host to start the match…' : 'Tap READY when you are set to race.')
      : 'Waiting for Host tab on this PC to respond…';
  } else {
    elBtnStartRoom.classList.remove('hidden');
    const unlimActive = isUnlimitedRoomActive();
    const canAfford = unlimActive || playerData.roomCards > 0;
    elBtnStartRoom.textContent = unlimActive ? 'START MATCH (FREE)' : (canAfford ? 'START MATCH (1 CARD)' : 'NEED 1 ROOM CARD');
    elBtnStartRoom.disabled = !canAfford;
    const guestCount = Math.max(0, state.players.length - 1);
    const notReadyGuests = state.players.filter((p) => !p.isHost && !p.ready).length;
    elRoomLobbyMsg.textContent = guestCount === 0
      ? 'Share the Invite Link or open in a 2nd tab to test multiplayer sync.'
      : (notReadyGuests > 0 ? `${notReadyGuests} player(s) not ready yet.` : 'All players ready! Host can start.');
  }
}

roomSync.onState((state) => {
  if (roomInLobby) renderRoomWaitingLobby(state);
});

roomSync.onError((msg) => {
  if (roomInLobby) elRoomLobbyMsg.textContent = msg;
  else elRoomJoinMsg.textContent = msg;
});

roomSync.onMatchStart((state) => {
  // Consume 1 Room Card on Host only when starting (unless 10h Unlimited pass is active)
  if (roomSync.isHostPlayer() && !isUnlimitedRoomActive()) {
    playerData.roomCards = Math.max(0, playerData.roomCards - 1);
    savePlayerData();
  }
  elRoomModal.classList.add('hidden');
  roomInLobby = false;
  startOrRestartRace({
    mode: 'room',
    biome: state.biome,
    weather: state.weather,
    lapDistance: ROOM_LAP_DISTANCE,
    totalLaps: state.laps,
  });
});

function renderRoomModal() {
  if (roomInLobby && roomSync.getState()) {
    renderRoomWaitingLobby(roomSync.getState()!);
    return;
  }

  const unlimActive = isUnlimitedRoomActive();
  const unlimRem = Math.max(0, (playerData.unlimitedRoomUntil || 0) - Date.now());
  const banner = document.getElementById('room-status-banner')!;
  const title = document.getElementById('room-card-status-title')!;
  const sub = document.getElementById('room-card-status-sub')!;
  const pill = document.getElementById('room-modal-card-pill')!;
  const createBtn = document.getElementById('btn-create-room-lobby') as HTMLButtonElement;

  banner.classList.toggle('unlimited', unlimActive);
  pill.classList.toggle('unlimited', unlimActive);

  if (unlimActive) {
    title.textContent = '10-Hour Unlimited Room Pass Active';
    sub.textContent = `Create unlimited custom rooms · Expires in ${formatCountdownMs(unlimRem)}`;
    pill.textContent = formatCountdownMs(unlimRem);
    createBtn.disabled = false;
  } else if (playerData.roomCards > 0) {
    title.textContent = `Room Cards: ${playerData.roomCards} Available`;
    sub.textContent = 'Starting a custom room consumes 1 Room Card (on match start)';
    pill.textContent = `${playerData.roomCards} ${playerData.roomCards === 1 ? 'Card' : 'Cards'}`;
    createBtn.disabled = false;
  } else {
    title.textContent = 'No Room Cards Available';
    sub.textContent = 'Play 10 mins (10h Unlimited) or 1 hour (+1 Card) in Events!';
    pill.textContent = '0 Cards';
    createBtn.disabled = true;
  }

  document.querySelectorAll('#room-biome-options .biome-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-biome') === roomDraftBiome);
  });
  document.querySelectorAll('#room-weather-options .weather-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-weather') === roomDraftWeather);
  });
  document.querySelectorAll('#room-laps-options .weather-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.getAttribute('data-laps')) === roomDraftLaps);
  });
}

document.getElementById('btn-open-room-match')!.addEventListener('click', () => {
  if (!roomInLobby) {
    roomDraftBiome = playerData.selectedBiome;
    roomDraftWeather = playerData.selectedWeather;
    setRoomView(roomActiveTab);
  }
  renderRoomModal();
  elRoomModal.classList.remove('hidden');
});
document.getElementById('btn-close-room')!.addEventListener('click', () => {
  elRoomModal.classList.add('hidden');
  syncProfileUI();
});
document.getElementById('tab-room-create')!.addEventListener('click', () => {
  setRoomView('create');
  renderRoomModal();
});
document.getElementById('tab-room-join')!.addEventListener('click', () => {
  elRoomJoinMsg.textContent = '';
  setRoomView('join');
  elRoomJoinInput.focus();
});
document.querySelectorAll('#room-biome-options .biome-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    roomDraftBiome = btn.getAttribute('data-biome') || 'nature';
    renderRoomModal();
  });
});
document.querySelectorAll('#room-weather-options .weather-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    roomDraftWeather = btn.getAttribute('data-weather') || 'sunset';
    renderRoomModal();
  });
});
document.querySelectorAll('#room-laps-options .weather-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    roomDraftLaps = Math.max(1, Math.min(3, Number(btn.getAttribute('data-laps')) || 2));
    renderRoomModal();
  });
});

document.getElementById('btn-create-room-lobby')!.addEventListener('click', () => {
  const newCode = generateRoomCode();
  roomCode = newCode;
  syncRoomCodeDisplays();
  setRoomView('lobby');
  roomSync.createRoom({
    code: newCode,
    host: getLocalRoomProfile(),
    biome: roomDraftBiome,
    weather: roomDraftWeather,
    laps: roomDraftLaps,
    targetDistance: ROOM_LAP_DISTANCE * roomDraftLaps,
    autoFillBots: true,
  });
  showRoomToast(`Room ${newCode} Created!`);
});

function performJoinRoom(rawCode: string): void {
  const clean = normalizeRoomCode(rawCode);
  if (!clean) {
    elRoomJoinMsg.textContent = 'Enter a valid Room Code (e.g. ASR-7429).';
    return;
  }
  elRoomJoinMsg.textContent = '';
  setRoomView('lobby');
  roomSync.joinRoom(clean, getLocalRoomProfile());
}

document.getElementById('btn-join-room-submit')!.addEventListener('click', () => {
  performJoinRoom(elRoomJoinInput.value);
});
elRoomJoinInput.addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.code === 'Enter') {
    e.preventDefault();
    performJoinRoom(elRoomJoinInput.value);
  }
});

const btnCopyCustomRoom = document.getElementById('btn-copy-custom-room')!;
btnCopyCustomRoom.addEventListener('click', () => {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(roomCode).catch(() => {});
  }
  showRoomToast(`Room Code ${roomCode} Copied!`);
});

document.getElementById('btn-share-room-link')!.addEventListener('click', () => {
  const url = buildInviteUrl(roomCode);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).catch(() => {});
  }
  showRoomToast(`Invite Link Copied! Share ${roomCode}`);
});

elRoomAutoFillToggle.addEventListener('change', () => {
  roomSync.updateSettings({ autoFillBots: elRoomAutoFillToggle.checked });
});

elBtnRoomReady.addEventListener('click', () => {
  const st = roomSync.getState();
  const me = st?.players.find((p) => p.id === localRoomPlayerId);
  roomSync.setReady(!(me && me.ready));
});

document.getElementById('btn-leave-room-lobby')!.addEventListener('click', () => {
  roomSync.leave();
  setRoomView('create');
  renderRoomModal();
});

elBtnStartRoom.addEventListener('click', () => {
  if (!roomSync.isHostPlayer()) return;
  if (!isUnlimitedRoomActive() && playerData.roomCards <= 0) return;
  roomSync.startMatch();
});

// Auto-detect ?room=CODE from browser URL so opening a shared invite link jumps straight into that room!
try {
  const urlParams = new URLSearchParams(window.location.search);
  const invitedRoom = urlParams.get('room');
  if (invitedRoom) {
    const cleanInvited = normalizeRoomCode(invitedRoom);
    if (cleanInvited) {
      elRoomJoinInput.value = cleanInvited;
      elRoomModal.classList.remove('hidden');
      performJoinRoom(cleanInvited);
      showRoomToast(`Joining Room ${cleanInvited}…`);
    }
  }
} catch {
  // Ignore URL parsing errors
}

// Live 1-second ticker for 10-Hour Unlimited Room Card countdown in Lobby, Room Modal & Events
const countdownTickerId = window.setInterval(() => {
  const unlimActive = isUnlimitedRoomActive();
  if (unlimActive) {
    const unlimRem = Math.max(0, (playerData.unlimitedRoomUntil || 0) - Date.now());
    const elLobbyCards = document.getElementById('lobby-room-cards')!;
    if (elLobbyCards) {
      elLobbyCards.textContent = `UNLIM ${formatCountdownMs(unlimRem)}`;
      elLobbyCards.classList.add('unlimited');
    }
    const elNavBadge = document.getElementById('room-nav-badge')!;
    if (elNavBadge) elNavBadge.textContent = 'UNLIMITED';
  }
  if (!elRoomModal.classList.contains('hidden')) {
    renderRoomModal();
  }
  if (!elEventsModal.classList.contains('hidden')) {
    const sec = Math.floor(playerData.stats.totalPlaySeconds);
    const cardInfo = isUnlimitedRoomActive()
      ? `Unlimited (${formatCountdownMs((playerData.unlimitedRoomUntil || 0) - Date.now())})`
      : `${playerData.roomCards} Room ${playerData.roomCards === 1 ? 'Card' : 'Cards'}`;
    document.getElementById('events-summary-stats')!.textContent =
      `Playtime: ${Math.floor(sec / 60)}m ${sec % 60}s · Wins: ${playerData.stats.totalWins} · ${cardInfo}`;
  }
}, 1000);

// ===== STAGE 7: FREE FIRE-STYLE AUTH SCREEN, GOOGLE AUTH, CLOUD SAVE & LEADERBOARD =====
let currentFirebaseUser: User | null = null;
const elAuthStateSignedOut = document.getElementById('auth-state-signedout');
const elAuthStateReady = document.getElementById('auth-state-ready');
const elAuthStatusMsg = document.getElementById('auth-status-msg');
const elAuthAccountPill = document.getElementById('auth-account-pill');
const elBtnTapToBegin = document.getElementById('btn-tap-to-begin');
const elBtnGoogleSignIn = document.getElementById('btn-google-signin');
const elBtnPlayGuest = document.getElementById('btn-play-guest');
const elBtnGoogleSignOut = document.getElementById('btn-google-signout');
const elAuthAvatar = document.getElementById('auth-user-avatar') as HTMLImageElement | null;
const elAuthGuestIcon = document.getElementById('auth-guest-icon');
const elAuthName = document.getElementById('auth-user-name');
const elLobbyProfileAvatar = document.getElementById('lobby-profile-avatar') as HTMLImageElement | null;
const elLbModal = document.getElementById('leaderboard-modal');
const elLbList = document.getElementById('leaderboard-list');

function getLocalMergePayload() {
  return {
    playerName: playerData.playerName,
    coins: playerData.coins,
    rankPoints: playerData.rankPoints || 0,
    level: playerData.level,
    equippedSkin: playerData.equippedSkin,
    ownedSkins: playerData.ownedSkins,
    wins: playerData.stats.totalWins,
    totalRaces: playerData.stats.totalRaces,
    bestNearMissScore: playerData.stats.bestNearMissScore || 0,
  };
}

function syncCloudIfSignedIn() {
  if (!currentFirebaseUser) return;
  saveCloudProfile(
    currentFirebaseUser.uid,
    currentFirebaseUser.displayName || playerData.playerName,
    currentFirebaseUser.photoURL,
    getLocalMergePayload()
  ).catch(() => {});
}

function syncAuthUI(user: User | null) {
  const isAuthenticated = Boolean(user) || guestModeSelected;
  // Never show "Sign in with Google" and "TAP TO BEGIN / Log Out" at the same time!
  elAuthStateSignedOut?.classList.toggle('hidden', isAuthenticated);
  elAuthStateReady?.classList.toggle('hidden', !isAuthenticated);
  elAuthAccountPill?.classList.toggle('hidden', !isAuthenticated);

  if (user) {
    const display = user.displayName || playerData.playerName || 'Racer';
    if (elAuthName) elAuthName.textContent = display;
    if (elAuthAvatar) {
      elAuthAvatar.src = user.photoURL || '';
      elAuthAvatar.style.display = user.photoURL ? 'block' : 'none';
    }
    if (elAuthGuestIcon) elAuthGuestIcon.style.display = user.photoURL ? 'none' : 'block';
    if (elLobbyProfileAvatar) {
      elLobbyProfileAvatar.src = user.photoURL || '';
      elLobbyProfileAvatar.classList.toggle('hidden', !user.photoURL);
    }
  } else if (guestModeSelected) {
    if (elAuthName) elAuthName.textContent = 'Guest';
    if (elAuthAvatar) elAuthAvatar.style.display = 'none';
    if (elAuthGuestIcon) elAuthGuestIcon.style.display = 'block';
    if (elLobbyProfileAvatar) elLobbyProfileAvatar.classList.add('hidden');
  } else {
    if (elLobbyProfileAvatar) elLobbyProfileAvatar.classList.add('hidden');
  }
}

function enterLobbyFromAuth() {
  appStage = 'lobby';
  elAuthScreen?.classList.add('hidden');
  elLobbyOverlay.classList.remove('hidden');
  syncProfileUI();
}

async function performLogOut() {
  try {
    sessionStorage.removeItem('asr_guest_mode');
  } catch {}
  guestModeSelected = false;
  elPauseModal.classList.add('hidden');
  settingsOpenedFromLobby = false;
  try {
    if (auth.currentUser) await signOut(auth);
  } catch {}
  currentFirebaseUser = null;
  if (elAuthStatusMsg) elAuthStatusMsg.textContent = '';
  syncAuthUI(null);
  appStage = 'auth';
  elLobbyOverlay.classList.add('hidden');
  elAuthScreen?.classList.remove('hidden');
  showRoomToast('Logged out — choose Google or Guest');
}

async function handleGoogleSignIn() {
  if (elAuthStatusMsg) elAuthStatusMsg.textContent = 'Connecting to Google…';
  try {
    const prefersRedirect = window.innerWidth <= 960 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    if (prefersRedirect) {
      await signInWithRedirect(auth, googleProvider);
      return;
    }
    await signInWithPopup(auth, googleProvider);
    if (elAuthStatusMsg) elAuthStatusMsg.textContent = '';
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      if (elAuthStatusMsg) elAuthStatusMsg.textContent = 'Redirecting to Google Sign-In…';
      signInWithRedirect(auth, googleProvider).catch(() => {
        if (elAuthStatusMsg) elAuthStatusMsg.textContent = 'Google Sign-In unavailable offline — use Play as Guest.';
      });
    } else if (code === 'auth/popup-closed-by-user') {
      if (elAuthStatusMsg) elAuthStatusMsg.textContent = 'Sign-in cancelled. Try again or Play as Guest.';
    } else {
      if (elAuthStatusMsg) elAuthStatusMsg.textContent = 'Google Sign-In unavailable — continuing as Guest works offline.';
    }
  }
}

elBtnGoogleSignIn?.addEventListener('click', () => {
  handleGoogleSignIn().catch(() => {});
});
elBtnPlayGuest?.addEventListener('click', () => {
  guestModeSelected = true;
  try {
    sessionStorage.setItem('asr_guest_mode', '1');
  } catch {}
  if (elAuthStatusMsg) elAuthStatusMsg.textContent = '';
  syncAuthUI(null);
});
elBtnTapToBegin?.addEventListener('click', () => {
  enterLobbyFromAuth();
});
elBtnGoogleSignOut?.addEventListener('click', () => {
  performLogOut().catch(() => {});
});
elBtnSettingsLogout?.addEventListener('click', () => {
  performLogOut().catch(() => {});
});

getRedirectResult(auth).catch(() => {});

const authUnsub = onAuthStateChanged(auth, async (user) => {
  currentFirebaseUser = user;
  if (user) {
    guestModeSelected = false;
    try { sessionStorage.removeItem('asr_guest_mode'); } catch {}
    if (elAuthStatusMsg) elAuthStatusMsg.textContent = '';
  }
  syncAuthUI(user);
  markAuthResolved();
  if (!user) return;
  if (user.displayName) {
    playerData.playerName = user.displayName.slice(0, 14);
  }
  const merged = await loadAndMergeCloudProfile(
    user.uid,
    user.displayName || playerData.playerName,
    user.photoURL,
    getLocalMergePayload()
  );
  if (merged) {
    playerData.coins = merged.gold;
    playerData.rankPoints = merged.rp;
    playerData.level = merged.level;
    playerData.ownedSkins = Array.from(new Set([...playerData.ownedSkins, ...merged.unlockedBikes]));
    playerData.stats.totalWins = merged.wins;
    playerData.stats.totalRaces = merged.totalRaces;
    playerData.stats.bestNearMissScore = merged.bestNearMissScore;
    savePlayerData();
    syncProfileUI();
    showRoomToast(`Cloud Save Synced — ${user.displayName || 'Racer'}`);
  }
});

// Top 10 Global Leaderboard Modal (Firestore ordered by RP descending)
async function renderLeaderboardModal() {
  if (!elLbList) return;
  elLbList.innerHTML = '<div class="upgrade-lvl" style="text-align:center;padding:18px;">Loading rankings...</div>';
  const rows = await fetchTopLeaderboard(10);
  if (rows.length === 0) {
    elLbList.innerHTML = '<div class="upgrade-lvl" style="text-align:center;padding:18px;">No cloud rankings yet — sign in with Google &amp; play Ranked!</div>';
    return;
  }
  elLbList.innerHTML = '';
  rows.forEach((p, idx) => {
    const row = document.createElement('div');
    const cls = idx === 0 ? ' top-1' : (idx === 1 ? ' top-2' : (idx === 2 ? ' top-3' : ''));
    row.className = `lb-row${cls}`;
    const avatarHtml = p.photoURL
      ? `<img class="auth-avatar" src="${p.photoURL}" alt="" />`
      : '';
    row.innerHTML = `
      <div class="lb-pos">${idx + 1}</div>
      ${avatarHtml}
      <div class="lb-meta">
        <div class="lb-name">${p.displayName}</div>
        <div class="lb-sub">LVL ${p.level} · ${p.wins} Wins · ${p.totalRaces} Races</div>
      </div>
      <div class="lb-rp">${p.rp.toLocaleString()} RP</div>
    `;
    elLbList.appendChild(row);
  });
}

document.getElementById('btn-open-leaderboard')?.addEventListener('click', () => {
  elLbModal?.classList.remove('hidden');
  renderLeaderboardModal().catch(() => {});
});
document.getElementById('btn-close-leaderboard')?.addEventListener('click', () => {
  elLbModal?.classList.add('hidden');
});

// Free Fire-Style Ranked Season Progression Modal (7-Tier Ladder & Claimable Rewards)
const elRankedModal = document.getElementById('ranked-modal')!;

function renderRankedModal() {
  const rp = playerData.rankPoints || 0;
  const currentTier = getRankTierByRp(rp);
  const gmRp = 3500;
  const remainingToGm = Math.max(0, gmRp - rp);
  const pct = Math.min(100, (rp / gmRp) * 100);
  const claimed = playerData.claimedRankRewards || [];

  document.getElementById('ranked-hero-crest')!.innerHTML = createRankCrestSvg(currentTier, 62);
  const elHeroTier = document.getElementById('ranked-hero-tier')!;
  elHeroTier.textContent = currentTier.name.toUpperCase();
  elHeroTier.style.color = currentTier.color;
  document.getElementById('ranked-hero-rp')!.textContent = `${rp.toLocaleString()} RP`;
  document.getElementById('ranked-hero-sub')!.textContent = remainingToGm > 0
    ? `${remainingToGm.toLocaleString()} RP remaining to reach Grandmaster`
    : 'GRANDMASTER ACHIEVED — Dominating Asphalt Squad Races!';
  document.getElementById('ranked-hero-progress')!.style.width = `${pct.toFixed(1)}%`;

  const list = document.getElementById('ranked-tiers-list')!;
  list.innerHTML = '';

  RANKED_TIERS.forEach((tier) => {
    const unlocked = rp >= tier.minRp;
    const isClaimed = claimed.includes(tier.id);
    const isCurrent = tier.id === currentTier.id;

    const row = document.createElement('div');
    row.className = `rank-tier-row${isCurrent ? ' is-current' : ''}${!unlocked ? ' is-locked' : ''}`;
    row.style.borderColor = isCurrent ? tier.color : (unlocked ? `${tier.color}66` : '');

    const crestWrap = document.createElement('div');
    crestWrap.className = 'rank-tier-crest';
    crestWrap.innerHTML = createRankCrestSvg(tier, 42);

    const meta = document.createElement('div');
    meta.className = 'rank-tier-meta';
    meta.innerHTML = `
      <div class="rank-tier-head">
        <span class="rank-tier-name" style="color:${tier.color};">${tier.name.toUpperCase()}</span>
        <span class="rank-tier-rp-req">${tier.minRp === 0 ? '0 RP' : (tier.id === 'grandmaster' ? '3,500+ RP' : `${tier.minRp.toLocaleString()} RP`)}</span>
        ${isCurrent ? '<span class="rank-tier-current-pill">CURRENT</span>' : ''}
      </div>
      <div class="rank-tier-reward">Reward: ${tier.rewardText}</div>
    `;

    const btn = document.createElement('button');
    btn.type = 'button';
    if (isClaimed) {
      btn.className = 'rank-claim-btn is-claimed';
      btn.textContent = 'CLAIMED';
      btn.disabled = true;
    } else if (unlocked) {
      btn.className = 'rank-claim-btn can-claim';
      btn.textContent = 'CLAIM';
      btn.addEventListener('click', () => {
        if (!playerData.claimedRankRewards) playerData.claimedRankRewards = [];
        if (playerData.claimedRankRewards.includes(tier.id)) return;
        playerData.claimedRankRewards.push(tier.id);
        tier.claim(playerData);
        savePlayerData();
        syncCloudIfSignedIn();
        applyCustomizationToPlayerBike();
        syncProfileUI();
        renderRankedModal();
        audio.playLevelUp();
      });
    } else {
      btn.className = 'rank-claim-btn is-locked';
      btn.textContent = `${(tier.minRp - rp).toLocaleString()} RP`;
      btn.disabled = true;
    }

    row.appendChild(crestWrap);
    row.appendChild(meta);
    row.appendChild(btn);
    list.appendChild(row);
  });
}

document.getElementById('btn-open-ranked')!.addEventListener('click', () => {
  renderRankedModal();
  elRankedModal.classList.remove('hidden');
});
document.getElementById('btn-close-ranked')!.addEventListener('click', () => {
  elRankedModal.classList.add('hidden');
  syncProfileUI();
});

// Free Fire-Style 3D Live Try-On Store (Rarity Cards + Live Preview + Smooth Zoom)
let storeOpen = false;
let previewSkinId: string | null = null;
let previewSuitId: string | null = null;

function closeStoreAndRevert() {
  storeOpen = false;
  previewSkinId = null;
  previewSuitId = null;
  elStoreModal.classList.add('hidden');
  applyCustomizationToPlayerBike();
  syncProfileUI();
}

function renderStore() {
  syncProfileUI();
  document.getElementById('tab-store-skins')!.classList.toggle('active', activeStoreTab === 'skins');
  document.getElementById('tab-store-suits')!.classList.toggle('active', activeStoreTab === 'suits');

  const grid = document.getElementById('store-grid')!;
  grid.innerHTML = '';

  const items = activeStoreTab === 'skins' ? BIKE_SKINS : RACER_SUITS;
  const ownedArr = activeStoreTab === 'skins' ? playerData.ownedSkins : playerData.ownedSuits;
  const equippedId = activeStoreTab === 'skins' ? playerData.equippedSkin : playerData.equippedSuit;
  const activePreviewId = activeStoreTab === 'skins' ? (previewSkinId || equippedId) : (previewSuitId || equippedId);

  items.forEach((item) => {
    const owned = ownedArr.includes(item.id);
    const equipped = equippedId === item.id;
    const isPreviewing = activePreviewId === item.id;
    const rarity = item.rarity || 'rare';
    const rarityLabel = rarity === 'legendary' ? 'LEGENDARY' : (rarity === 'epic' ? 'EPIC' : 'RARE');

    const card = document.createElement('div');
    card.className = `store-card rarity-${rarity} ${equipped ? 'equipped' : ''} ${isPreviewing ? 'previewing' : ''}`;
    card.setAttribute('data-preview-item', item.id);
    const isExclusive = Boolean((item as any).exclusive);
    card.innerHTML = `
      <div class="store-card-left">
        <div class="swatch-preview" style="background:${item.swatch};"></div>
        <div>
          <div class="rarity-row">
            <span class="rarity-badge ${rarity}">${rarityLabel}</span>
            ${isPreviewing ? '<span class="preview-tag">LIVE PREVIEW</span>' : ''}
          </div>
          <div class="upgrade-name">${item.name}</div>
          <div class="upgrade-lvl">${item.desc}</div>
        </div>
      </div>
      <button type="button" class="btn-upgrade" data-item="${item.id}" ${!owned && (isExclusive || playerData.coins < item.price) ? 'disabled' : ''}>
        ${equipped ? 'Equipped' : (owned ? 'Equip' : (isExclusive ? 'Ranked Reward' : `${item.price.toLocaleString()} Gold`))}
      </button>
    `;
    grid.appendChild(card);
  });

  // Clicking card anywhere previews LIVE on the 3D bike/rider inside the Glass Garage
  grid.querySelectorAll('.store-card[data-preview-item]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.btn-upgrade')) return;
      const id = card.getAttribute('data-preview-item');
      if (activeStoreTab === 'skins') previewSkinId = id;
      else previewSuitId = id;
      applyCustomizationToPlayerBike(previewSkinId, previewSuitId);
      renderStore();
    });
  });

  grid.querySelectorAll('.btn-upgrade[data-item]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-item');
      const list = activeStoreTab === 'skins' ? BIKE_SKINS : RACER_SUITS;
      const ownedList = activeStoreTab === 'skins' ? playerData.ownedSkins : playerData.ownedSuits;
      const item = list.find((x) => x.id === id);
      if (!item) return;

      if (ownedList.includes(id)) {
        if (activeStoreTab === 'skins') { playerData.equippedSkin = id; previewSkinId = id; }
        else { playerData.equippedSuit = id; previewSuitId = id; }
      } else if (!(item as any).exclusive && playerData.coins >= item.price) {
        playerData.coins -= item.price;
        ownedList.push(id);
        if (activeStoreTab === 'skins') { playerData.equippedSkin = id; previewSkinId = id; }
        else { playerData.equippedSuit = id; previewSuitId = id; }
      }
      savePlayerData();
      syncCloudIfSignedIn();
      applyCustomizationToPlayerBike(previewSkinId, previewSuitId);
      renderStore();
    });
  });
}

document.getElementById('tab-store-skins')!.addEventListener('click', () => {
  activeStoreTab = 'skins';
  renderStore();
});
document.getElementById('tab-store-suits')!.addEventListener('click', () => {
  activeStoreTab = 'suits';
  renderStore();
});
document.getElementById('btn-open-store')!.addEventListener('click', () => {
  storeOpen = true;
  previewSkinId = playerData.equippedSkin;
  previewSuitId = playerData.equippedSuit;
  applyCustomizationToPlayerBike(previewSkinId, previewSuitId);
  renderStore();
  elStoreModal.classList.remove('hidden');
});
document.getElementById('btn-close-store')!.addEventListener('click', closeStoreAndRevert);

// Vault Modal (Owned Bike Skins & Racer Suits — instant equip)
function renderVault() {
  syncProfileUI();
  document.getElementById('tab-vault-skins')!.classList.toggle('active', activeVaultTab === 'skins');
  document.getElementById('tab-vault-suits')!.classList.toggle('active', activeVaultTab === 'suits');

  const grid = document.getElementById('vault-grid')!;
  grid.innerHTML = '';
  const items = activeVaultTab === 'skins' ? BIKE_SKINS : RACER_SUITS;
  const ownedArr = activeVaultTab === 'skins' ? playerData.ownedSkins : playerData.ownedSuits;
  const equippedId = activeVaultTab === 'skins' ? playerData.equippedSkin : playerData.equippedSuit;

  items.filter((item) => ownedArr.includes(item.id)).forEach((item) => {
    const equipped = equippedId === item.id;
    const card = document.createElement('div');
    card.className = `store-card ${equipped ? 'equipped' : ''}`;
    card.innerHTML = `
      <div class="store-card-left">
        <div class="swatch-preview" style="background:${item.swatch};"></div>
        <div>
          <div class="upgrade-name">${item.name}</div>
          <div class="upgrade-lvl">${item.desc}</div>
        </div>
      </div>
      <button type="button" class="btn-upgrade" data-vault-item="${item.id}" ${equipped ? 'disabled' : ''}>
        ${equipped ? 'Equipped' : 'Equip'}
      </button>
    `;
    grid.appendChild(card);
  });

  grid.querySelectorAll('.btn-upgrade[data-vault-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-vault-item');
      if (activeVaultTab === 'skins') playerData.equippedSkin = id;
      else playerData.equippedSuit = id;
      savePlayerData();
      applyCustomizationToPlayerBike();
      renderVault();
    });
  });
}
document.getElementById('tab-vault-skins')!.addEventListener('click', () => {
  activeVaultTab = 'skins';
  renderVault();
});
document.getElementById('tab-vault-suits')!.addEventListener('click', () => {
  activeVaultTab = 'suits';
  renderVault();
});
document.getElementById('btn-open-vault')!.addEventListener('click', () => {
  renderVault();
  elVaultModal.classList.remove('hidden');
});
document.getElementById('btn-close-vault')!.addEventListener('click', () => {
  elVaultModal.classList.add('hidden');
  syncProfileUI();
});

// Events Modal
function renderEvents() {
  syncProfileUI();
  const sec = Math.floor(playerData.stats.totalPlaySeconds);
  const cardInfo = isUnlimitedRoomActive()
    ? `Unlimited (${formatCountdownMs((playerData.unlimitedRoomUntil || 0) - Date.now())})`
    : `${playerData.roomCards} Room ${playerData.roomCards === 1 ? 'Card' : 'Cards'}`;
  document.getElementById('events-summary-stats')!.textContent =
    `Playtime: ${Math.floor(sec / 60)}m ${sec % 60}s · Wins: ${playerData.stats.totalWins} · ${cardInfo}`;

  const listEl = document.getElementById('events-list')!;
  listEl.innerHTML = '';
  EVENTS_CONFIG.forEach((ev) => {
    const prog = ev.progress(playerData);
    const claimed = playerData.claimedEvents.includes(ev.id);
    const ready = !claimed && prog >= ev.target;
    const pct = Math.min(100, (prog / ev.target) * 100);

    const card = document.createElement('div');
    card.className = `event-card ${ready ? 'ready' : ''}`;
    card.innerHTML = `
      <div class="event-head">
        <div class="upgrade-name">${ev.title}</div>
        <div class="event-reward">${ev.rewardText}</div>
      </div>
      <div class="upgrade-lvl">${ev.desc}</div>
      <div class="xp-track"><div class="xp-fill" style="width:${pct}%;"></div></div>
      <div class="upgrade-foot">
        <span class="upgrade-lvl">${ev.formatProgress(playerData)}</span>
        <button type="button" class="btn-upgrade" data-event="${ev.id}" ${ready ? '' : 'disabled'}>
          ${claimed ? 'Claimed' : (ready ? 'Claim Reward' : 'In Progress')}
        </button>
      </div>
    `;
    listEl.appendChild(card);
  });

  listEl.querySelectorAll('.btn-upgrade[data-event]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-event');
      const ev = EVENTS_CONFIG.find((e) => e.id === id);
      if (!ev || playerData.claimedEvents.includes(id)) return;
      if (ev.progress(playerData) >= ev.target) {
        ev.claim(playerData);
        playerData.claimedEvents.push(id);
        savePlayerData();
        applyCustomizationToPlayerBike();
        renderEvents();
      }
    });
  });
}

document.getElementById('btn-open-events')!.addEventListener('click', () => {
  renderEvents();
  elEventsModal.classList.remove('hidden');
});
document.getElementById('btn-close-events')!.addEventListener('click', () => {
  elEventsModal.classList.add('hidden');
  syncProfileUI();
});

function renderGarage() {
  syncProfileUI();
  const list = document.getElementById('garage-upgrade-list')!;
  const stats = getPlayerBikeStats();
  const items = [
    {
      key: 'topSpeed',
      name: 'Top Speed',
      spec: `${stats.baseMaxKmh} km/h (Nitro ${stats.nitroMaxKmh} km/h)`,
      desc: '+8 km/h max speed per level',
    },
    {
      key: 'mobility',
      name: 'Mobility',
      spec: `${stats.steerSpeed.toFixed(1)} m/s agility`,
      desc: 'Faster lane switching & sharper lean response',
    },
    {
      key: 'brake',
      name: 'Brake Power',
      spec: `${Math.round(stats.brakeDecel)} m/s² stopping force`,
      desc: 'Stronger deceleration in tight traffic',
    },
  ];

  list.innerHTML = '';
  items.forEach((item) => {
    const k = item.key as keyof typeof playerData.upgrades;
    const lvl = playerData.upgrades[k];
    const isMax = lvl >= 10;
    const cost = getUpgradeCost(lvl);

    const card = document.createElement('div');
    card.className = 'upgrade-card';

    let pipsHtml = '';
    for (let p = 1; p <= 10; p++) {
      pipsHtml += `<div class="stat-pip ${p <= lvl ? 'filled' : ''}"></div>`;
    }

    card.innerHTML = `
      <div class="upgrade-head">
        <div>
          <div class="upgrade-name">${item.name}</div>
          <div class="upgrade-lvl">${item.desc}</div>
        </div>
        <div class="upgrade-spec">${item.spec}</div>
      </div>
      <div class="stat-pips">${pipsHtml}</div>
      <div class="upgrade-foot">
        <span class="upgrade-lvl">Level ${lvl} / 10</span>
        <button type="button" class="btn-upgrade" data-stat="${item.key}" ${isMax || playerData.tokens < cost ? 'disabled' : ''}>
          ${isMax ? 'Maxed' : `Upgrade (${cost} ${cost === 1 ? 'Token' : 'Tokens'})`}
        </button>
      </div>
    `;
    list.appendChild(card);
  });

  list.querySelectorAll('.btn-upgrade[data-stat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const statKey = btn.getAttribute('data-stat') as keyof typeof playerData.upgrades | null;
      if (!statKey) return;
      const lvl = playerData.upgrades[statKey];
      const cost = getUpgradeCost(lvl);
      if (lvl < 10 && playerData.tokens >= cost) {
        playerData.tokens -= cost;
        playerData.upgrades[statKey] = lvl + 1;
        savePlayerData();
        renderGarage();
      }
    });
  });

  const buyTokenBtn = document.getElementById('btn-buy-token') as HTMLButtonElement;
  buyTokenBtn.disabled = playerData.coins < 250;
}

function openGarage(fromEl: HTMLElement) {
  garageReturnTarget = fromEl;
  fromEl.classList.add('hidden');
  renderGarage();
  elGarageModal.classList.remove('hidden');
}

document.getElementById('btn-open-garage-lobby')!.addEventListener('click', () => openGarage(elLobbyOverlay));
document.getElementById('btn-open-garage-finish')!.addEventListener('click', () => openGarage(elFinishModal));
document.getElementById('btn-close-garage')!.addEventListener('click', () => {
  elGarageModal.classList.add('hidden');
  garageReturnTarget.classList.remove('hidden');
  syncProfileUI();
});
document.getElementById('btn-buy-token')!.addEventListener('click', () => {
  if (playerData.coins >= 250) {
    playerData.coins -= 250;
    playerData.tokens += 1;
    savePlayerData();
    renderGarage();
  }
});
document.getElementById('btn-claim-levelup')!.addEventListener('click', () => {
  elLevelUpModal.classList.add('hidden');
});

function returnToLobby() {
  game.phase = 'lobby';
  appStage = 'lobby';
  elAuthScreen?.classList.add('hidden');
  game.paused = false;
  game.curveStrength = 0;
  game.pitchAngle = 0;
  game.suspOffsetY = 0;
  updateCurvedRoadGeometry(0);
  document.body.classList.add('in-lobby');
  elFinishModal.classList.add('hidden');
  elGarageModal.classList.add('hidden');
  elStoreModal.classList.add('hidden');
  elVaultModal.classList.add('hidden');
  elEventsModal.classList.add('hidden');
  elRoomModal.classList.add('hidden');
  elLevelUpModal.classList.add('hidden');
  elPauseModal.classList.add('hidden');
  elExitConfirmModal.classList.add('hidden');
  settingsOpenedFromLobby = false;
  storeOpen = false;
  previewSkinId = null;
  previewSuitId = null;
  applyCustomizationToPlayerBike();
  playerBike.riderHeadGroup.visible = true;
  elCountdownOverlay.classList.add('hidden');
  document.getElementById('hud-lap-badge')!.classList.add('hidden');
  elLobbyOverlay.classList.remove('hidden');
  elNitroVignette.style.opacity = '0';
  game.isCrashed = false;
  setVisorCrackVisible(false);
  game.crashHoldTimer = 0;
  game.crashHitStop = 0;
  game.crashTilt = 0;
  elLightningFlash.style.opacity = '0';
  drawSpeedLines(0, false);
  // In Lobby: show ONLY the standing Lobby racer, NEVER the seated bike rider!
  playerBike.riderGroup.visible = false;
  lobbyRacer.visible = true;
  if (playerBike.glbRacer) playerBike.glbRacer.setHeadVisible(true);
  botRacers.forEach((b) => { b.bike.root.visible = false; });
  trafficPool.forEach((v) => { v.mesh.visible = false; });
  for (let i = 0; i < exhaustParticles.length; i++) exhaustParticles[i].mesh.visible = false;
  for (let i = 0; i < mistParticles.length; i++) mistParticles[i].sprite.visible = false;
  for (let i = 0; i < sparks.length; i++) sparks[i].mesh.visible = false;
  audio.updateEngine(0, false, false, 0.016);
  audio.updateRain(false);
  applyMapPreset(playerData.selectedWeather, playerData.selectedBiome);
  syncTouchVisibility();
  syncProfileUI();
}
document.getElementById('btn-return-lobby')!.addEventListener('click', returnToLobby);

syncProfileUI();
applyMapPreset(playerData.selectedWeather, playerData.selectedBiome);

function triggerNearMissPopup(title?: string, sub?: string, isLap?: boolean) {
  const toast = document.createElement('div');
  toast.className = `near-miss-toast${isLap ? ' lap-toast' : ''}`;
  toast.innerHTML = `<div class="near-miss-title">${title || 'NEAR MISS +100'}</div><div class="near-miss-sub">${sub || '+20% NITRO REFILL'}</div>`;
  elNearMissLayer.appendChild(toast);
  setTimeout(() => {
    if (toast.parentNode) toast.parentNode.removeChild(toast);
  }, isLap ? 1800 : 1200);
}

function resetBots() {
  botRacers.forEach((b) => {
    b.distance = 0;
    b.x = LANE_CENTERS[b.startLane];
    b.targetLane = b.startLane;
    b.speed = 0;
    b.steerVel = 0;
    b.leanAngle = 0;
    b.wheelRot = 0;
    b.thinkTimer = 0.08 * (b.id + 1);
    b.crashCooldown = 0;
    b.finished = false;
    b.finishTime = 0;
    b.bike.root.visible = true;
    b.bike.root.position.set(b.x, 0, 0);
    b.bike.root.rotation.set(0, 0, 0);
    b.bike.leanGroup.rotation.set(0, 0, 0);
  });
}

// Strict safe lane spacing check: minimum bumper-to-bumper gap >= 18 units along Z
function isLaneClearAtZ(selfIdx: number, lane: number, candidateZ: number, selfLenZ: number, extraPad = 18): boolean {
  for (let j = 0; j < trafficPool.length; j++) {
    if (j === selfIdx) continue;
    const o = trafficPool[j];
    if (!o.active) continue;
    if (o.lane === lane || o.targetLane === lane) {
      const minCenterDist = (selfLenZ + o.lengthZ) * 0.5 + extraPad;
      if (Math.abs(o.trackDist - candidateZ) < minCenterDist) {
        return false;
      }
    }
  }
  return true;
}

function findSafeSpawnSlot(selfIdx: number, selfLenZ: number, baseZ: number): { lane: number; z: number } {
  let z = baseZ;
  for (let attempt = 0; attempt < 16; attempt++) {
    const startLane = Math.floor(Math.random() * 4);
    for (let k = 0; k < 4; k++) {
      const lane = (startLane + k) % 4;
      if (isLaneClearAtZ(selfIdx, lane, z, selfLenZ, 18)) {
        return { lane, z };
      }
    }
    z += selfLenZ + 22;
  }
  return { lane: selfIdx % 4, z };
}

function resetTraffic() {
  for (let i = 0; i < trafficPool.length; i++) {
    trafficPool[i].active = false;
  }
  for (let i = 0; i < trafficPool.length; i++) {
    const v = trafficPool[i];
    const baseZ = 105 + Math.floor(i / 2) * 62 + (i % 2) * 28;
    const slot = findSafeSpawnSlot(i, v.lengthZ, baseZ);
    v.lane = slot.lane;
    v.targetLane = slot.lane;
    v.x = LANE_CENTERS[v.lane];
    v.trackDist = slot.z;
    v.relZ = -v.trackDist;
    v.speed = (v.type === 'truck' ? 52 : 70 + ((i * 13) % 40)) / 3.6;
    v.nearMissed = false;
    v.hitCooldown = 0;
    v.active = true;
    v.indicatorDir = 0;
    v.indicatorTimer = 0;
    v.changingLane = false;
    v.changeCooldown = 4 + (i % 5) * 2.2;
    v.indMatL.color.setHex(0x3b2a08);
    v.indMatR.color.setHex(0x3b2a08);
    v.indHaloL.visible = false;
    v.indHaloR.visible = false;
    v.mesh.visible = true;
  }
}

function startOrRestartRace(opts?: any) {
  audio.init();
  appStage = 'race';
  elAuthScreen?.classList.add('hidden');
  const isExplicit = opts && typeof opts === 'object' && opts.mode;
  if (isExplicit) {
    game.activeMode = opts.mode;
    game.activeBiome = opts.biome;
    game.activeWeather = opts.weather;
    game.lapDistance = opts.lapDistance;
    game.totalLaps = opts.totalLaps;
  } else {
    // Standard Ranked or Classic start from Lobby (or Restart Race keeping mode)
    const mode = playerData.selectedMode === 'classic' ? 'classic' : 'ranked';
    game.activeMode = mode;
    if (mode === 'ranked') {
      // Ranked automatically picks one of the 4 maps at random
      game.activeBiome = BIOME_IDS[Math.floor(Math.random() * BIOME_IDS.length)];
      game.activeWeather = ['sunset', 'night', 'rain'][Math.floor(Math.random() * 3)];
    } else {
      game.activeBiome = playerData.selectedBiome;
      game.activeWeather = playerData.selectedWeather;
    }
    game.lapDistance = getLevelRaceDistance(playerData.level);
    game.totalLaps = 1;
  }
  game.totalRaceDistance = game.lapDistance * game.totalLaps;
  game.currentLap = 1;
  game.lastBannerLap = 1;

  // Update 3D gantry banner & HUD target distance labels
  if (game.totalLaps > 1) {
    drawFinishBannerCanvas(`LAP 1 / ${game.totalLaps} · ${game.lapDistance}M`, '#c084fc');
  } else {
    drawFinishBannerCanvas(`FINISH · ${game.lapDistance}M`, '#fbbf24');
  }
  document.getElementById('hud-distance-target')!.textContent = `/ ${game.lapDistance.toLocaleString()} m`;
  document.getElementById('hud-target-end')!.textContent = `${game.lapDistance.toLocaleString()} m`;
  document.getElementById('hud-map-tag')!.textContent = getBiomeInfo(game.activeBiome).name;
  const elLapBadge = document.getElementById('hud-lap-badge')!;
  elLapBadge.classList.toggle('hidden', game.totalLaps <= 1);
  elLapBadge.textContent = `LAP 1 / ${game.totalLaps}`;

  game.phase = 'countdown';
  game.paused = false;
  game.countdownTimer = 2.6;
  game.lastCountdownTick = 4;
  document.body.classList.remove('in-lobby');
  game.distance = 0;
  game.speed = 0;
  game.topSpeedKmh = 0;
  game.playerX = LANE_CENTERS[2];
  game.steerVel = 0;
  game.leanAngle = 0;
  game.pitchAngle = 0;
  game.suspOffsetY = 0;
  game.curveStrength = 0;
  game.nitro = 100;
  game.score = 0;
  game.nearMissCount = 0;
  game.crashCount = 0;
  game.elapsedTime = 0;
  game.shakeTrauma = 0;
  game.invulnTimer = 0;
  game.isCrashed = false;
  game.crashHitStop = 0;
  game.crashHoldTimer = 0;
  game.crashTilt = 0;
  game.crashYaw = 0;
  game.crashYawTarget = 0;
  game.crashSkidSpeed = 0;
  game.bikeYaw = 0;
  game.camRoll = 0;
  setVisorCrackVisible(false);
  game.playerFinishTime = 0;
  game.liveRank = 1;
  game.lastGear = 1;
  game.lightningTimer = 5 + Math.random() * 5;
  audio.lastGear = 1;

  playerBike.root.rotation.set(0, 0, 0);
  playerBike.root.position.set(game.playerX, 0, 0);
  updateCurvedRoadGeometry(0);

  elLobbyOverlay.classList.add('hidden');
  elFinishModal.classList.add('hidden');
  elStoreModal.classList.add('hidden');
  elVaultModal.classList.add('hidden');
  elEventsModal.classList.add('hidden');
  elRoomModal.classList.add('hidden');
  elGarageModal.classList.add('hidden');
  elLevelUpModal.classList.add('hidden');
  elPauseModal.classList.add('hidden');
  elExitConfirmModal.classList.add('hidden');
  settingsOpenedFromLobby = false;
  storeOpen = false;
  previewSkinId = null;
  previewSuitId = null;
  applyCustomizationToPlayerBike();
  elCountdownOverlay.classList.remove('hidden');
  elCountdownText.textContent = '3';
  elCountdownText.classList.remove('is-go');
  elLightningFlash.style.opacity = '0';
  elNearMissLayer.innerHTML = '';
  for (let i = 0; i < exhaustParticles.length; i++) exhaustParticles[i].mesh.visible = false;
  for (let i = 0; i < mistParticles.length; i++) mistParticles[i].sprite.visible = false;
  for (let i = 0; i < sparks.length; i++) sparks[i].mesh.visible = false;

  applyMapPreset(game.activeWeather, game.activeBiome);
  resetBots();
  resetTraffic();
  syncTouchVisibility();
}

document.getElementById('btn-start')!.addEventListener('click', () => startOrRestartRace());
document.getElementById('btn-restart')!.addEventListener('click', () => {
  if (game.activeMode === 'room') {
    startOrRestartRace({
      mode: 'room',
      biome: game.activeBiome,
      weather: game.activeWeather,
      lapDistance: game.lapDistance,
      totalLaps: game.totalLaps,
    });
  } else {
    startOrRestartRace();
  }
});

// Lobby 3D turntable drag-to-spin
let draggingLobby = false;
let lastDragX = 0;
canvas.addEventListener('pointerdown', (e) => {
  if (game.phase !== 'lobby') return;
  draggingLobby = true;
  lastDragX = e.clientX;
});
window.addEventListener('pointermove', (e) => {
  if (!draggingLobby || game.phase !== 'lobby') return;
  const dx = e.clientX - lastDragX;
  lastDragX = e.clientX;
  game.lobbyAngle += dx * 0.01;
}, winSig);
window.addEventListener('pointerup', () => { draggingLobby = false; }, winSig);
window.addEventListener('pointercancel', () => { draggingLobby = false; }, winSig);

// Keyboard controls
function modalsClosed() {
  return (
    elStoreModal.classList.contains('hidden') &&
    elVaultModal.classList.contains('hidden') &&
    elEventsModal.classList.contains('hidden') &&
    elRoomModal.classList.contains('hidden') &&
    elRankedModal.classList.contains('hidden') &&
    (!elLbModal || elLbModal.classList.contains('hidden')) &&
    elGarageModal.classList.contains('hidden') &&
    elLevelUpModal.classList.contains('hidden') &&
    elPauseModal.classList.contains('hidden')
  );
}

window.addEventListener('keydown', (e: KeyboardEvent) => {
  if (document.activeElement === elNameInput) return;
  const k = e.code;
  if (k === 'F8') {
    e.preventDefault();
    toggleGlassTuner();
    return;
  }
  if (k === 'F9') {
    e.preventDefault();
    toggleRiderTuner();
    return;
  }
  if (k === 'Escape') {
    if (!elExitConfirmModal.classList.contains('hidden')) {
      elExitConfirmModal.classList.add('hidden');
    } else if (settingsOpenedFromLobby && !elPauseModal.classList.contains('hidden')) {
      resumeRace();
    } else if (storeOpen && !elStoreModal.classList.contains('hidden')) {
      closeStoreAndRevert();
    } else if (!elVaultModal.classList.contains('hidden')) {
      elVaultModal.classList.add('hidden');
    } else if (!elRankedModal.classList.contains('hidden')) {
      elRankedModal.classList.add('hidden');
      syncProfileUI();
    } else if (elLbModal && !elLbModal.classList.contains('hidden')) {
      elLbModal.classList.add('hidden');
    } else if (game.paused) {
      resumeRace();
    } else if (game.phase === 'racing' || game.phase === 'countdown') {
      pauseRace();
    }
    return;
  }
  if (k === 'ArrowUp' || k === 'KeyW') { input.up = true; e.preventDefault(); }
  if (k === 'ArrowDown' || k === 'KeyS') { input.down = true; e.preventDefault(); }
  if (k === 'ArrowLeft' || k === 'KeyA') { input.left = true; e.preventDefault(); }
  if (k === 'ArrowRight' || k === 'KeyD') { input.right = true; e.preventDefault(); }
  if (k === 'KeyC' && game.phase === 'racing' && !game.paused) { toggleCameraMode(); }
  if (k === 'KeyH' && game.phase === 'racing' && !game.paused) { triggerHorn(); }
  if (k === 'Space') {
    input.boost = true;
    e.preventDefault();
    if (game.phase === 'lobby' && modalsClosed()) startOrRestartRace();
  }
  if (k === 'Enter' && appStage === 'lobby' && game.phase !== 'racing' && game.phase !== 'countdown' && modalsClosed()) {
    startOrRestartRace();
  }
}, winSig);

window.addEventListener('keyup', (e) => {
  const k = e.code;
  if (k === 'ArrowUp' || k === 'KeyW') input.up = false;
  if (k === 'ArrowDown' || k === 'KeyS') input.down = false;
  if (k === 'ArrowLeft' || k === 'KeyA') input.left = false;
  if (k === 'ArrowRight' || k === 'KeyD') input.right = false;
  if (k === 'Space') input.boost = false;
}, winSig);

// Single source of truth for shattered visor glass overlay (strictly Player-only physical collisions!)
function setVisorCrackVisible(show: boolean): void {
  elVisorCrackOverlay.classList.toggle('active', show);
  if (!show) {
    game.visorCrackTimer = 0;
    elCrashVignette.style.opacity = '0';
  }
}

// Dev F9 Live Rider Fit Calibration Tuner (hidden by default; copies exact JSON to clipboard)
const livePoseParams: RiderPoseParams = { ...DEFAULT_SEATED_POSE };
const elTunerPanel = document.getElementById('rider-tuner-panel')!;
const tunerKeys: Array<keyof RiderPoseParams> = [
  'seatY', 'seatZ', 'scale', 'torsoLean', 'armPitch', 'armSpread', 'legHipPitch', 'kneeBend',
];
let tunerOpen = false;

function applyLivePoseToAllRiders() {
  if (playerBike.glbRacer) playerBike.glbRacer.applySeatedPoseParams(livePoseParams);
  botRacers.forEach((b) => {
    if (b.bike.glbRacer) b.bike.glbRacer.applySeatedPoseParams(livePoseParams);
  });
}

function syncTunerUI() {
  tunerKeys.forEach((key) => {
    const inputEl = document.getElementById(`tuner-${key}`) as HTMLInputElement | null;
    const valEl = document.getElementById(`tuner-val-${key}`);
    const v = livePoseParams[key];
    if (inputEl) inputEl.value = String(v);
    if (valEl) valEl.textContent = (key === 'seatY' || key === 'seatZ' || key === 'scale') ? v.toFixed(2) : String(Math.round(v));
  });
}

function toggleRiderTuner(forceOpen?: boolean) {
  tunerOpen = forceOpen !== undefined ? forceOpen : !tunerOpen;
  elTunerPanel.classList.toggle('open', tunerOpen);
  if (tunerOpen) syncTunerUI();
}

tunerKeys.forEach((key) => {
  const inputEl = document.getElementById(`tuner-${key}`) as HTMLInputElement | null;
  if (!inputEl) return;
  inputEl.addEventListener('input', () => {
    livePoseParams[key] = Number(inputEl.value);
    syncTunerUI();
    applyLivePoseToAllRiders();
  });
});

document.getElementById('tuner-close-btn')!.addEventListener('click', () => toggleRiderTuner(false));
document.getElementById('tuner-reset-btn')!.addEventListener('click', () => {
  Object.assign(livePoseParams, DEFAULT_SEATED_POSE);
  syncTunerUI();
  applyLivePoseToAllRiders();
});
document.getElementById('tuner-copy-btn')!.addEventListener('click', () => {
  const btn = document.getElementById('tuner-copy-btn')!;
  const json = JSON.stringify(livePoseParams, null, 2);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(json).catch(() => {});
  }
  btn.textContent = 'Copied JSON!';
  window.setTimeout(() => { btn.textContent = 'Copy Exact Values'; }, 1600);
});

// Lightweight Dev F8 Windscreen-Only Glass Tuner (hidden by default)
const elGlassPanel = document.getElementById('glass-tuner-panel')!;
const elGlassColor = document.getElementById('glass-color') as HTMLInputElement;
const elGlassOpacity = document.getElementById('glass-opacity') as HTMLInputElement;
const elGlassRoughness = document.getElementById('glass-roughness') as HTMLInputElement;
const elGlassValOpacity = document.getElementById('glass-val-opacity')!;
const elGlassValRoughness = document.getElementById('glass-val-roughness')!;
const elGlassTargets = document.getElementById('glass-targets-list')!;
let glassTunerOpen = false;

function applyGlassParamsToAllBikes() {
  const col = elGlassColor.value;
  const op = Number(elGlassOpacity.value);
  const rough = Number(elGlassRoughness.value);
  elGlassValOpacity.textContent = op.toFixed(2);
  elGlassValRoughness.textContent = rough.toFixed(2);
  [playerBike, ...botRacers.map((b) => b.bike)].forEach((bk) => {
    if (!bk.windscreenMat) return;
    bk.windscreenMat.color.set(col);
    bk.windscreenMat.opacity = op;
    bk.windscreenMat.roughness = rough;
    bk.windscreenMat.transparent = true;
    bk.windscreenMat.depthWrite = false;
    bk.windscreenMat.needsUpdate = true;
  });
}

function renderGlassTargetsList() {
  elGlassTargets.innerHTML = '';
  const cands = playerBike.glassCandidates;
  if (!cands || cands.length === 0) {
    elGlassTargets.innerHTML = '<div style="font-size:10px;color:#94a3b8;">Waiting for superbike.glb...</div>';
    return;
  }
  cands.forEach((entry) => {
    const lbl = document.createElement('label');
    lbl.className = 'glass-target-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = entry.active;
    cb.addEventListener('change', () => {
      entry.active = cb.checked;
      if (cb.checked && playerBike.windscreenMat) {
        entry.mesh.material = playerBike.windscreenMat;
        entry.mesh.castShadow = false;
        entry.mesh.renderOrder = 3;
      } else {
        entry.mesh.material = entry.origMat;
        entry.mesh.castShadow = true;
      }
    });
    const span = document.createElement('span');
    span.textContent = entry.label;
    lbl.appendChild(cb);
    lbl.appendChild(span);
    elGlassTargets.appendChild(lbl);
  });
}

function toggleGlassTuner(forceOpen?: boolean) {
  glassTunerOpen = forceOpen !== undefined ? forceOpen : !glassTunerOpen;
  elGlassPanel.classList.toggle('open', glassTunerOpen);
  if (glassTunerOpen) renderGlassTargetsList();
}

elGlassColor.addEventListener('input', applyGlassParamsToAllBikes);
elGlassOpacity.addEventListener('input', applyGlassParamsToAllBikes);
elGlassRoughness.addEventListener('input', applyGlassParamsToAllBikes);
document.getElementById('glass-close-btn')!.addEventListener('click', () => toggleGlassTuner(false));
document.getElementById('glass-reset-btn')!.addEventListener('click', () => {
  elGlassColor.value = '#0c1218';
  elGlassOpacity.value = '0.24';
  elGlassRoughness.value = '0.06';
  applyGlassParamsToAllBikes();
});

// Emit bright orange-yellow metallic friction sparks scraping along the asphalt during crash skid
function emitAsphaltSkidSparks(px: number, dir: number) {
  for (let i = 0; i < 3; i++) {
    const s = sparks[Math.floor(Math.random() * SPARK_COUNT)];
    s.mesh.visible = true;
    s.mesh.position.set(px + dir * (0.25 + Math.random() * 0.3), 0.06, (Math.random() - 0.5) * 0.9);
    s.vx = -dir * (2.5 + Math.random() * 4.5);
    s.vy = 1.4 + Math.random() * 3.8;
    s.vz = 4.0 + Math.random() * 7.5;
    s.life = 0.22 + Math.random() * 0.22;
  }
}

// Multi-touch pointer bindings
function bindTouchButton(id: string, key: keyof typeof input) {
  const btn = document.getElementById(id)!;
  const down = (e: Event) => {
    e.preventDefault();
    audio.init();
    input[key] = true;
    btn.classList.add('pressed');
  };
  const up = (e: Event) => {
    e.preventDefault();
    input[key] = false;
    btn.classList.remove('pressed');
  };
  btn.addEventListener('pointerdown', down);
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('pointerleave', up);
}

bindTouchButton('touch-left', 'left');
bindTouchButton('touch-right', 'right');
bindTouchButton('touch-brake', 'down');
bindTouchButton('touch-boost', 'boost');
bindTouchButton('touch-gas', 'up');
const btnTouchCam = document.getElementById('touch-cam')!;
btnTouchCam.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  btnTouchCam.classList.add('pressed');
  toggleCameraMode();
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
  btnTouchCam.addEventListener(ev, () => btnTouchCam.classList.remove('pressed'));
});
const btnTouchHorn = document.getElementById('touch-horn')!;
btnTouchHorn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  btnTouchHorn.classList.add('pressed');
  triggerHorn();
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
  btnTouchHorn.addEventListener(ev, () => btnTouchHorn.classList.remove('pressed'));
});

// =========================================================================
// 9. LEVEL-SCALED BOT AI, TRAFFIC SIMULATION & COLLISIONS
// =========================================================================
function updateBots(dt: number) {
  const levelNorm = (playerData.level - 1) / 99; // 0 at Lvl 1 -> 1 at Lvl 100
  const botBaseMaxKmh = 174 + levelNorm * 76;     // 174 km/h (Lvl 1) -> 250 km/h (Lvl 100)
  const botAccel = 18 + levelNorm * 18;           // 18 -> 36 m/s^2
  const lookahead = 48 + levelNorm * 58;          // 48m -> 106m lookahead
  const thinkInterval = 0.36 - levelNorm * 0.27;  // 0.36s -> 0.09s reaction
  const maxSteerSpeed = 5.0 + levelNorm * 5.2;    // 5.0 -> 10.2 m/s lateral agility

  for (let bIdx = 0; bIdx < botRacers.length; bIdx++) {
    const b = botRacers[bIdx];
    if (b.crashCooldown > 0) b.crashCooldown = Math.max(0, b.crashCooldown - dt);

    if (!b.finished) {
      // Dynamic target speed scaled by player level + bot personality
      const wave = Math.sin(game.elapsedTime * 0.7 + b.id * 2.1) * (4 / 3.6);
      const targetTop = ((botBaseMaxKmh * b.speedBias) / 3.6) + wave;

      // Check traffic ahead in bot's current path
      b.thinkTimer -= dt;
      if (b.thinkTimer <= 0) {
        b.thinkTimer = thinkInterval;

        let nearestInTarget = Infinity;
        for (let i = 0; i < trafficPool.length; i++) {
          const v = trafficPool[i];
          if (!v.active) continue;
          const distAhead = v.trackDist - b.distance;
          if (distAhead > -2 && distAhead < lookahead) {
            if (Math.abs(v.x - LANE_CENTERS[b.targetLane]) < 1.35 || Math.abs(v.x - b.x) < 1.35) {
              if (distAhead < nearestInTarget) nearestInTarget = distAhead;
            }
          }
        }

        // Switch lanes if blocked ahead
        if (nearestInTarget < lookahead) {
          let bestLane = b.targetLane;
          let bestScore = -Infinity;
          for (let l = 0; l < 4; l++) {
            let minClear = lookahead + 60;
            for (let i = 0; i < trafficPool.length; i++) {
              const v = trafficPool[i];
              if (!v.active) continue;
              const d = v.trackDist - b.distance;
              if (d > -4 && d < minClear && Math.abs(v.x - LANE_CENTERS[l]) < 1.4) {
                minClear = d;
              }
            }
            // Penalize jumping across multiple lanes or overlapping another bike
            let bikePenalty = 0;
            if (Math.abs(game.distance - b.distance) < 4.5 && Math.abs(game.playerX - LANE_CENTERS[l]) < 1.2) {
              bikePenalty = 24;
            }
            for (let ob = 0; ob < botRacers.length; ob++) {
              if (ob === bIdx) continue;
              if (Math.abs(botRacers[ob].distance - b.distance) < 4.5 && Math.abs(botRacers[ob].x - LANE_CENTERS[l]) < 1.2) {
                bikePenalty = 24;
              }
            }
            const distCost = Math.abs(l - b.targetLane) * 8;
            const laneScore = minClear - distCost - bikePenalty;
            if (laneScore > bestScore) {
              bestScore = laneScore;
              bestLane = l;
            }
          }
          b.targetLane = bestLane;
        }
      }

      // Accelerate / match traffic if momentarily trapped right behind a vehicle
      let emergencySlow = false;
      for (let i = 0; i < trafficPool.length; i++) {
        const v = trafficPool[i];
        if (!v.active) continue;
        const dAhead = v.trackDist - b.distance;
        if (dAhead > 0 && dAhead < 14 && Math.abs(v.x - b.x) < v.halfWidth + 0.55) {
          emergencySlow = true;
          break;
        }
      }

      if (emergencySlow && levelNorm > 0.35) {
        b.speed = Math.max(20, b.speed - 28 * dt);
      } else if (b.speed < targetTop) {
        b.speed = Math.min(targetTop, b.speed + botAccel * dt);
      } else {
        b.speed = Math.max(targetTop, b.speed - 10 * dt);
      }

      b.distance += b.speed * dt;
      if (b.distance >= game.totalRaceDistance) {
        b.distance = game.totalRaceDistance;
        b.finished = true;
        b.finishTime = game.elapsedTime;
      }
    } else {
      // Coast gently past the finish line
      b.speed = Math.max(0, b.speed - 18 * dt);
      b.distance += b.speed * dt;
    }

    // Smooth lateral steering toward target lane
    const desiredX = LANE_CENTERS[b.targetLane];
    const dxLane = desiredX - b.x;
    const desiredVel = THREE.MathUtils.clamp(dxLane * 4.5, -maxSteerSpeed, maxSteerSpeed);
    b.steerVel = THREE.MathUtils.damp(b.steerVel, desiredVel, 10, dt);
    b.x = THREE.MathUtils.clamp(b.x + b.steerVel * dt, -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);

    const targetLean = THREE.MathUtils.clamp(-b.steerVel * 0.055, -0.42, 0.42);
    b.leanAngle = THREE.MathUtils.damp(b.leanAngle, targetLean, 9, dt);

    // Bot vs Traffic collision check
    if (!b.finished && b.crashCooldown <= 0) {
      for (let i = 0; i < trafficPool.length; i++) {
        const v = trafficPool[i];
        if (!v.active) continue;
        const dx = Math.abs(b.x - v.x);
        const dz = Math.abs(b.distance - v.trackDist);
        if (dx < 0.42 + v.halfWidth && dz < 1.02 + v.halfLength) {
          b.speed = Math.max(15, b.speed * 0.52);
          b.crashCooldown = 1.1;
          const pushDir = b.x >= v.x ? 1 : -1;
          b.x = THREE.MathUtils.clamp(v.x + pushDir * (v.halfWidth + 0.7), -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);
          break;
        }
      }
    }

    // Gentle player-vs-bot lateral rub separation
    if (!b.finished && game.phase === 'racing') {
      const pdx = game.playerX - b.x;
      const pdz = Math.abs(game.distance - b.distance);
      if (Math.abs(pdx) < 0.74 && pdz < 1.75) {
        const sep = pdx >= 0 ? 1 : -1;
        game.playerX = THREE.MathUtils.clamp(game.playerX + sep * 0.14, -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);
        b.x = THREE.MathUtils.clamp(b.x - sep * 0.14, -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);
      }
    }

    // Sync real remote multiplayer players (RTDB ~10 Hz telemetry with smooth lerp interpolation!)
    if (game.activeMode === 'room') {
      const remotes = roomSync.getRemotePlayers();
      if (bIdx < remotes.length) {
        const rp = remotes[bIdx];
        b.name = rp.name;
        b.distance = THREE.MathUtils.damp(b.distance, rp.progress, 9, dt);
        b.x = THREE.MathUtils.damp(b.x, rp.laneX, 9, dt);
        b.speed = rp.speed;
        b.finished = rp.finished;
        b.finishTime = rp.finishTime;
      }
      if (bIdx === 0) {
        roomSync.pushTelemetry({
          progress: game.distance,
          laneX: game.playerX,
          speed: game.speed,
          finished: game.phase === 'finished',
          finishTime: game.playerFinishTime,
        });
      }
    }

    // Update 3D mesh relative to player camera (curved highway alignment)
    const relZ = game.distance - b.distance;
    const curveX = getRoadCurveOffset(relZ, game.curveStrength);
    const curveYaw = -Math.atan(getRoadCurveSlope(relZ, game.curveStrength));
    b.bike.root.visible = relZ > -1150 && relZ < 45;
    b.bike.root.position.set(b.x + curveX, 0, relZ);
    b.bike.root.rotation.y = curveYaw;
    b.bike.leanGroup.rotation.z = b.leanAngle;
    b.bike.leanGroup.rotation.y = -b.steerVel * 0.02;
    b.bike.frontAssembly.rotation.y = -b.steerVel * 0.015;

    b.wheelRot -= (b.speed * dt) / 0.34;
    spinBikeWheels(b.bike, b.wheelRot);
  }
}

function computeLiveStandings() {
  const list = [
    {
      id: 'player',
      name: 'YOU',
      isPlayer: true,
      dotHex: '#f59e0b',
      distance: Math.min(game.totalRaceDistance, game.distance),
      finished: game.phase === 'finished',
      finishTime: game.playerFinishTime,
      speed: game.speed,
    },
  ];
  for (let i = 0; i < botRacers.length; i++) {
    const b = botRacers[i];
    list.push({
      id: b.name,
      name: b.name,
      isPlayer: false,
      dotHex: b.dotHex,
      distance: Math.min(game.totalRaceDistance, b.distance),
      finished: b.finished,
      finishTime: b.finishTime,
      speed: b.speed,
    });
  }

  list.sort((a, b) => {
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    return b.distance - a.distance;
  });
  return list;
}

let playSaveAccum = 0;

function updateSimulation(dt: number) {
  const bikeStats = getPlayerBikeStats();
  if (game.paused) return;

  // Track total playtime across lobby and racing for Events system
  playerData.stats.totalPlaySeconds += dt;
  playSaveAccum += dt;
  if (playSaveAccum >= 5) {
    playSaveAccum = 0;
    savePlayerData();
    if (!elEventsModal.classList.contains('hidden')) renderEvents();
    else {
      const readyCount = countReadyEvents();
      document.getElementById('events-ready-badge')!.textContent = readyCount > 0 ? `${readyCount} Claim` : 'View';
    }
  }

  if (game.hornCooldown > 0) game.hornCooldown = Math.max(0, game.hornCooldown - dt);

  if (game.phase === 'lobby') {
    const inAuthShowcase = appStage === 'splash' || appStage === 'auth';
    if (!draggingLobby || inAuthShowcase) {
      game.lobbyAngle += dt * (inAuthShowcase ? 0.24 : (storeOpen ? 0.25 : 0.42));
    }
    // In Lobby / Auth showcase: strictly show ONLY standing racer beside bike (temporarily reveal seated rider ONLY while F9 tuner is open!)
    const sideOffset = -0.34;
    const cosA = Math.cos(game.lobbyAngle);
    const sinA = Math.sin(game.lobbyAngle);
    playerBike.root.visible = true;
    playerBike.riderGroup.visible = tunerOpen;
    playerBike.riderHeadGroup.visible = true;
    if (playerBike.glbRacer) playerBike.glbRacer.setHeadVisible(true);
    lobbyRacer.visible = !tunerOpen;
    lobbyRacer.rotation.set(0, 0, 0);
    if (lobbyRacerGlb && lobbyRacerGlb.neckBone && lobbyRacerGlb.headBone) {
      lobbyRacerGlb.neckBone.rotation.set(0, 0, 0);
      lobbyRacerGlb.headBone.rotation.set(0, 0, 0);
    }
    playerBike.root.position.set(cosA * sideOffset, 0.225, -sinA * sideOffset);
    playerBike.root.rotation.set(0, game.lobbyAngle, 0);
    playerBike.leanGroup.rotation.set(0, 0, Math.sin(performance.now() * 0.0014) * 0.015);
    playerBike.frontAssembly.rotation.y = 0;
    for (let f = 0; f < playerBike.nitroFlames.length; f++) playerBike.nitroFlames[f].visible = false;
    turntableGroup.rotation.y = game.lobbyAngle;

    botRacers.forEach((b) => { b.bike.root.visible = false; });
    trafficPool.forEach((v) => { v.mesh.visible = false; });

    // Dramatic low-angle showcase camera on Stage 2 (auth); crisp standard framing in Stage 3 (lobby)
    const targetLobbyFov = inAuthShowcase ? 42 : (storeOpen ? 44 : 48);
    const targetCamX = inAuthShowcase ? Math.sin(performance.now() * 0.00035) * 0.55 : (storeOpen ? 0.95 : 1.15);
    const targetCamY = inAuthShowcase ? 1.12 : (storeOpen ? 1.48 : 1.62);
    const targetCamZ = inAuthShowcase ? 3.35 : (storeOpen ? 3.25 : 4.15);
    const lookOffsetX = inAuthShowcase ? 0.0 : (storeOpen ? 0.42 : 0.08);
    const lookOffsetY = inAuthShowcase ? 0.92 : (storeOpen ? 0.96 : 0.95);

    camera.fov = THREE.MathUtils.damp(camera.fov, targetLobbyFov, 7, dt);
    camera.updateProjectionMatrix();
    camera.position.x = THREE.MathUtils.damp(camera.position.x, targetCamX, 6, dt);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, targetCamY, 6, dt);
    camera.position.z = THREE.MathUtils.damp(camera.position.z, targetCamZ, 6, dt);
    _vec3A.set(lookOffsetX, lookOffsetY, 0);
    camera.lookAt(_vec3A);

    drawSpeedLines(0, false);
    audio.updateEngine(0, false, false);
    return;
  }
  lobbyRacer.visible = false;

  let isBoosting = false;
  if (game.phase === 'racing') {
    game.elapsedTime += dt;

    // Realistic Crash Skid, Fall & Sparks Physics (~1.45s low-side topple + 3-5m asphalt slide + orange sparks!)
    if (game.crashHoldTimer > 0) {
      game.crashHoldTimer = Math.max(0, game.crashHoldTimer - dt);

      // Friction deceleration sliding bike forward 3-5 meters along asphalt
      game.crashSkidSpeed = Math.max(0, game.crashSkidSpeed - 5.2 * dt);
      game.speed = game.crashSkidSpeed;
      game.distance += game.crashSkidSpeed * dt;
      game.playerX = THREE.MathUtils.clamp(game.playerX + game.crashDir * game.crashSkidSpeed * 0.16 * dt, -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);

      // Topple bike rapidly onto its side (±78° = ±1.36 rad) with slight yaw spin (±24°)
      game.leanAngle = THREE.MathUtils.damp(game.leanAngle, game.crashTilt, 10.5, dt);
      game.crashYaw = THREE.MathUtils.damp(game.crashYaw, game.crashYawTarget, 7.5, dt);
      playerBike.root.position.set(game.playerX, 0.16 * Math.abs(Math.sin(game.leanAngle)), 0);
      playerBike.leanGroup.rotation.z = game.leanAngle;
      playerBike.leanGroup.rotation.y = game.crashYaw;
      playerBike.leanGroup.rotation.x = 0;
      playerBike.leanGroup.visible = true;

      // Bright orange-yellow metallic friction sparks scraping along asphalt while skidding!
      if (game.crashSkidSpeed > 0.6) {
        emitAsphaltSkidSparks(game.playerX, game.crashDir);
      }
      for (let si = 0; si < SPARK_COUNT; si++) {
        const sp = sparks[si];
        if (!sp.mesh.visible) continue;
        sp.life -= dt;
        if (sp.life <= 0) {
          sp.mesh.visible = false;
          continue;
        }
        sp.vy -= 18 * dt;
        sp.mesh.position.x += sp.vx * dt;
        sp.mesh.position.y = Math.max(0.04, sp.mesh.position.y + sp.vy * dt);
        sp.mesh.position.z += sp.vz * dt;
      }

      elNitroVignette.style.opacity = '0';
      updateBots(dt);
      audio.updateEngine(0, false, false, dt, 1);

      if (game.crashHoldTimer <= 0) {
        // Choose the widest open clear lane (check active traffic within ±28m)
        let bestLane = 1;
        let bestClearDist = -1;
        for (let l = 0; l < 4; l++) {
          let minD = 999;
          for (let j = 0; j < trafficPool.length; j++) {
            const ov = trafficPool[j];
            if (!ov.active) continue;
            if (Math.abs(ov.x - LANE_CENTERS[l]) < 1.9) {
              const dAhead = Math.abs(ov.trackDist - game.distance);
              if (dAhead < minD) minD = dAhead;
            }
          }
          if (minD > bestClearDist) {
            bestClearDist = minD;
            bestLane = l;
          }
        }
        game.playerX = LANE_CENTERS[bestLane];
        game.steerVel = 0;
        game.leanAngle = 0;
        game.bikeYaw = 0;
        game.crashTilt = 0;
        game.crashYaw = 0;
        game.crashYawTarget = 0;
        game.crashSkidSpeed = 0;
        playerBike.leanGroup.rotation.set(0, 0, 0);
        // STRICT full stop reset: 0 km/h & Gear N/1 so player accelerates from standstill again!
        game.speed = 0;
        game.lastGear = 1;
        game.isCrashed = false;
        game.invulnTimer = 1.55; // Brief invulnerability blink on respawn
        setVisorCrackVisible(false);
      }

      if (game.shakeTrauma > 0) {
        game.shakeTrauma = Math.max(0, game.shakeTrauma - dt * 1.3);
      }
      const crashInCockpit = game.cameraMode === 'cockpit';
      playerBike.riderGroup.visible = !crashInCockpit;
      if (crashInCockpit) {
        playerBike.root.updateMatrixWorld(true);
        _vec3A.copy(playerBike.cockpitAnchorLocal);
        playerBike.leanGroup.localToWorld(_vec3A);
        camera.position.copy(_vec3A);
      } else {
        camera.position.x = THREE.MathUtils.damp(camera.position.x, game.playerX * 0.78, 6, dt);
        camera.position.y = THREE.MathUtils.damp(camera.position.y, 1.95, 6, dt);
        camera.position.z = THREE.MathUtils.damp(camera.position.z, 5.2, 6, dt);
      }
      const shakeMagC = game.shakeTrauma * game.shakeTrauma * 0.38;
      camera.position.x += (Math.random() - 0.5) * shakeMagC;
      camera.position.y += (Math.random() - 0.5) * shakeMagC * 0.7;
      _vec3A.set(game.playerX * 0.85, 0.9, -14);
      camera.lookAt(_vec3A);
      camera.rotateZ(-game.leanAngle * (crashInCockpit ? 0.55 : 0.08));
      updateHud(bikeStats);
      return;
    }

    // Nitro Boost availability
    const wantsBoost = input.boost && game.nitro > 1;
    isBoosting = wantsBoost && !input.down;
    if (isBoosting) {
      game.nitro = Math.max(0, game.nitro - 26 * dt);
      if (Math.random() < 0.75) emitExhaustParticle(game.playerX);
    } else {
      game.nitro = Math.min(100, game.nitro + 6.5 * dt);
    }

    // Realistic 6-Gear Superbike Torque Curve (~3.55s from 0 to 100 km/h under normal throttle)
    const curKmh = game.speed * 3.6;
    const gearPull = curKmh < 45 ? 1.0 : (curKmh < 100 ? 0.90 : (curKmh < 160 ? 0.72 : (curKmh < 220 ? 0.54 : 0.38)));
    const autoGas = touchControlsVisible && !input.down;
    const accelerating = input.up || autoGas || isBoosting;

    const topTarget = isBoosting ? bikeStats.nitroMaxSpeed : bikeStats.baseMaxSpeed;
    if (input.down) {
      game.speed = Math.max(0, game.speed - bikeStats.brakeDecel * 0.65 * dt);
    } else if (isBoosting) {
      game.speed = Math.min(topTarget, game.speed + (NITRO_ACCEL_RATE * (0.65 + 0.35 * gearPull)) * dt);
    } else if (accelerating) {
      if (game.speed < bikeStats.baseMaxSpeed) {
        game.speed = Math.min(bikeStats.baseMaxSpeed, game.speed + (ACCEL_RATE * gearPull) * dt);
      } else {
        game.speed = Math.max(bikeStats.baseMaxSpeed, game.speed - COAST_DECEL * 1.2 * dt);
      }
    } else {
      game.speed = Math.max(0, game.speed - COAST_DECEL * dt);
    }

    const kmh = game.speed * 3.6;
    if (kmh > game.topSpeedKmh) game.topSpeedKmh = kmh;

    // Advance player distance
    game.distance += game.speed * dt;

    // Smooth dynamic highway curve strength (straightens cleanly near start & lap/finish line)
    const curLapDist = game.distance % game.lapDistance;
    const edgeFade = THREE.MathUtils.clamp(curLapDist / 260, 0, 1) *
                     THREE.MathUtils.clamp((game.lapDistance - curLapDist) / 280, 0, 1);
    const targetCurve = (Math.sin(game.distance * 0.0042) * 0.00032 + Math.sin(game.distance * 0.0086) * 0.00012) * edgeFade;
    game.curveStrength = THREE.MathUtils.damp(game.curveStrength, targetCurve, 4.5, dt);

    // Smooth dynamic slow-motion hit-stop during crash impact (0.8s Traffic Rider sequence)
    if (game.crashHitStop > 0) {
      game.crashHitStop = Math.max(0, game.crashHitStop - dt);
    }
    const rawDt = dt;
    if (game.crashHitStop > 0) {
      const k = 1 - game.crashHitStop / 0.8;
      dt = rawDt * (0.28 + 0.72 * k);
    }
    if (!game.isCrashed && game.visorCrackTimer > 0) {
      game.visorCrackTimer = Math.max(0, game.visorCrackTimer - rawDt);
      if (game.visorCrackTimer <= 0) {
        setVisorCrackVisible(false);
      }
    }

    // Realistic 3D Motorcycle Steering & Leaning Physics (kill 2D flat sliding!)
    const sensMult = playerData.settings.sensitivity / 100;
    const btnSteer = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const steerDir = (steerMode === 'tilt' && touchControlsVisible && btnSteer === 0)
      ? tiltSteerValue
      : btnSteer;
    const speedFactor = THREE.MathUtils.clamp(game.speed / 12, 0.25, 1.15);
    const targetSteerVel = steerDir * bikeStats.steerSpeed * sensMult * speedFactor;
    game.steerVel = THREE.MathUtils.damp(game.steerVel, targetSteerVel, bikeStats.steerDamp, dt);
    game.playerX = THREE.MathUtils.clamp(game.playerX + game.steerVel * dt, -PLAYABLE_X_LIMIT, PLAYABLE_X_LIMIT);

    // Smooth Banking / Lean up to ±30° (0.5236 rad), scaled by speed for weighty grounded feel
    const leanScale = THREE.MathUtils.clamp(game.speed / 18, 0.15, 1.0);
    const targetLean = -steerDir * 0.5236 * leanScale;
    game.leanAngle = THREE.MathUtils.damp(game.leanAngle, targetLean, 7.5, dt);

    // Subtle Yaw Turn (±9° = ±0.157 rad) into lane change, counter-straightening on release
    const targetYaw = -steerDir * 0.157 * leanScale;
    game.bikeYaw = THREE.MathUtils.damp(game.bikeYaw, targetYaw, 8.2, dt);

    // Realistic Bike Suspension Physics (brake nose dip, acceleration/nitro mini-wheelie, subtle road bob)
    const hardBraking = input.down && game.speed > 5;
    const targetPitch = hardBraking ? -0.088 : (isBoosting ? 0.072 : (accelerating && game.speed < bikeStats.baseMaxSpeed * 0.96 ? 0.028 : 0));
    game.pitchAngle = THREE.MathUtils.damp(game.pitchAngle, targetPitch, 9.5, dt);
    const currentGear = Math.max(1, Math.min(6, Math.ceil((game.speed * 3.6) / 48)));
    if (currentGear > game.lastGear && game.speed > 10) {
      game.suspOffsetY = 0.04; // Tiny suspension kick on upshift
    }
    game.lastGear = currentGear;
    game.suspOffsetY = THREE.MathUtils.damp(game.suspOffsetY, 0, 11, dt);
    const roadVibration = Math.sin(performance.now() * 0.024) * 0.006 * speedFactor;

    // Bike visual transforms (banking roll + subtle yaw turn + suspension pitch)
    playerBike.root.position.set(game.playerX, game.suspOffsetY + roadVibration, 0);
    playerBike.root.rotation.set(0, 0, 0);
    playerBike.leanGroup.rotation.z = game.leanAngle;
    playerBike.leanGroup.rotation.y = game.bikeYaw;
    playerBike.leanGroup.rotation.x = game.pitchAngle;
    playerBike.frontAssembly.rotation.y = -steerDir * 0.14;
    playerBike.riderGroup.position.y = isBoosting ? -0.03 : (hardBraking ? 0.015 : 0);

    // Emit rear tire smoke/sparks during hard braking & water spray mist in Stormy Rain
    game.mistTimer += dt;
    if (hardBraking && game.speed > 16 && game.mistTimer > 0.04) {
      game.mistTimer = 0;
      emitMistParticle(game.playerX + (Math.random() - 0.5) * 0.18, 0.14, 0.92, 0xd1d5db, 0.42, 0.45, 7 + game.speed * 0.18);
      if (game.speed > 34 && Math.random() < 0.35) {
        const s = sparks[Math.floor(Math.random() * SPARK_COUNT)];
        if (!s.mesh.visible) {
          s.mesh.visible = true;
          s.mesh.position.set(game.playerX, 0.08, 0.85);
          s.vx = (Math.random() - 0.5) * 2.2;
          s.vy = 1.2 + Math.random() * 2.2;
          s.vz = 5 + Math.random() * 4;
          s.life = 0.18;
        }
      }
    } else if (game.activeWeather === 'rain' && playerData.settings.graphics === 'high' && game.speed > 10 && game.mistTimer > 0.055) {
      game.mistTimer = 0;
      emitMistParticle(game.playerX + (Math.random() - 0.5) * 0.24, 0.18, 1.05, 0xcbd5e1, 0.65, 0.28, 9 + game.speed * 0.25);
    }

    // Wheel rotation (real GLB wheels + procedural fallback)
    game.wheelRot -= (game.speed * dt) / 0.34;
    spinBikeWheels(playerBike, game.wheelRot);

    // Tail brake light + additive bloom halo & nitro flames
    const isHighGfx = playerData.settings.graphics === 'high';
    const brakeIntensity = input.down ? 5.2 : (game.activeWeather === 'night' ? 2.4 : 1.2);
    playerBike.tailLightMat.emissiveIntensity = brakeIntensity;
    if (playerBike.tailLightGlow) playerBike.tailLightGlow.intensity = brakeIntensity;
    if (playerBike.tailHalo) {
      playerBike.tailHalo.material.opacity = (input.down ? 0.95 : (game.activeWeather === 'night' ? 0.65 : 0.35)) * (isHighGfx ? 1 : 0.4);
      const s = input.down ? 1.55 : 1.0;
      playerBike.tailHalo.scale.set(1.15 * s, 0.68 * s, 1);
    }

    for (let f = 0; f < playerBike.nitroFlames.length; f++) {
      const flame = playerBike.nitroFlames[f];
      flame.visible = isBoosting;
      if (isBoosting) {
        const flick = 0.85 + Math.random() * 0.5;
        flame.scale.set(1, flick, 1);
      }
    }

    elNitroVignette.style.opacity = isBoosting ? '1' : '0';

    // Smooth post-crash recovery invulnerability (NO jarring blink disappearance!)
    if (game.invulnTimer > 0) {
      game.invulnTimer = Math.max(0, game.invulnTimer - dt);
    }
    playerBike.leanGroup.visible = true;
    playerBike.riderGroup.visible = true;
    const showHead = game.cameraMode !== 'cockpit';
    playerBike.riderHeadGroup.visible = showHead;
    if (playerBike.glbRacer) playerBike.glbRacer.setHeadVisible(showHead);

    // Update 3 AI Bots
    updateBots(dt);

    // Traffic update (smart indicators, lane changes, horn yielding, curved placement, water spray)
    const playerHalfW = 0.42;
    const playerHalfL = 1.02;
    const blinkOn = Math.floor(performance.now() / 160) % 2 === 0;
    let leadDist = game.distance;
    for (let b = 0; b < botRacers.length; b++) {
      if (botRacers[b].distance > leadDist) leadDist = botRacers[b].distance;
    }

    for (let i = 0; i < trafficPool.length; i++) {
      const v = trafficPool[i];
      if (!v.active) continue;

      // Dynamic lane speed-matching: never clip or pass through slower trucks/cars ahead!
      let maxAllowedSpeed = Infinity;
      for (let j = 0; j < trafficPool.length; j++) {
        if (j === i) continue;
        const o = trafficPool[j];
        if (!o.active) continue;
        const samePath =
          o.lane === v.lane ||
          o.targetLane === v.lane ||
          Math.abs(o.x - v.x) < Math.max(v.halfWidth, o.halfWidth) * 1.45;
        if (!samePath) continue;
        if (o.trackDist > v.trackDist) {
          const bumperGap = (o.trackDist - v.trackDist) - (v.lengthZ + o.lengthZ) * 0.5;
          if (bumperGap < 14) {
            if (o.speed < maxAllowedSpeed) maxAllowedSpeed = o.speed;
            if (bumperGap < 4.5) {
              // Maintain strict minimum separation so cars never merge inside trucks
              v.trackDist = o.trackDist - ((v.lengthZ + o.lengthZ) * 0.5 + 4.5);
              v.speed = Math.min(v.speed, o.speed);
            }
          }
        }
      }
      if (maxAllowedSpeed < Infinity && v.speed > maxAllowedSpeed) {
        v.speed = THREE.MathUtils.damp(v.speed, maxAllowedSpeed, 6.0, dt);
      }

      v.trackDist += v.speed * dt;
      v.relZ = game.distance - v.trackDist;
      if (v.hitCooldown > 0) v.hitCooldown -= dt;

      // Occasional autonomous smart lane change with amber blinking indicator first
      if (!v.changingLane && v.relZ < -18 && v.relZ > -180) {
        v.changeCooldown -= dt;
        if (v.changeCooldown <= 0) {
          v.changeCooldown = 6 + Math.random() * 7;
          const dir = Math.random() < 0.5 ? -1 : 1;
          const cand = v.lane + dir;
          if (cand >= 0 && cand <= 3 && isLaneClearAtZ(i, cand, v.trackDist, v.lengthZ, 18)) {
            v.targetLane = cand;
            v.indicatorDir = dir;
            v.indicatorTimer = 0.9; // Blink before sliding over
            v.changingLane = true;
          }
        }
      }

      // Execute lane change & blink amber turn indicators
      let laneYaw = 0;
      if (v.changingLane) {
        if (v.indicatorTimer > 0) {
          v.indicatorTimer -= dt;
        } else {
          const destX = LANE_CENTERS[v.targetLane];
          const dxDest = destX - v.x;
          const step = 3.2 * dt;
          if (Math.abs(dxDest) <= step) {
            v.x = destX;
            v.lane = v.targetLane;
            v.changingLane = false;
            v.indicatorDir = 0;
          } else {
            const move = Math.sign(dxDest) * step;
            v.x += move;
            laneYaw = -Math.sign(dxDest) * 0.08;
          }
        }
      }
      const leftBlink = v.indicatorDir < 0 && blinkOn;
      const rightBlink = v.indicatorDir > 0 && blinkOn;
      v.indMatL.color.setHex(leftBlink ? 0xffbf00 : 0x3b2a08);
      v.indMatR.color.setHex(rightBlink ? 0xffbf00 : 0x3b2a08);
      v.indHaloL.visible = leftBlink;
      v.indHaloR.visible = rightBlink;

      const wRot = -(v.speed * dt) / 0.4;
      for (let w = 0; w < v.wheels.length; w++) {
        v.wheels[w].rotation.x += wRot;
      }

      if (v.relZ > 32) {
        if (leadDist < game.totalRaceDistance - 380) {
          // Strict safe spawn spacing across lanes: min gap >= (lenA + lenB) * 0.5 + 18
          const baseZ = Math.max(game.distance + 420, leadDist + 220) + Math.random() * 140;
          const slot = findSafeSpawnSlot(i, v.lengthZ, baseZ);
          v.lane = slot.lane;
          v.targetLane = slot.lane;
          v.x = LANE_CENTERS[slot.lane];
          v.trackDist = slot.z;
          v.relZ = game.distance - v.trackDist;
          v.speed = (v.type === 'truck' ? 50 + Math.random() * 16 : 68 + Math.random() * 44) / 3.6;
          v.nearMissed = false;
          v.hitCooldown = 0;
          v.changingLane = false;
          v.indicatorDir = 0;
        } else {
          v.active = false;
          v.mesh.visible = false;
          continue;
        }
      }

      const curveX = getRoadCurveOffset(v.relZ, game.curveStrength);
      const curveYaw = -Math.atan(getRoadCurveSlope(v.relZ, game.curveStrength));
      v.mesh.position.set(v.x + curveX, 0, v.relZ);
      v.mesh.rotation.y = curveYaw + laneYaw;
      v.mesh.visible = v.relZ > -1150 && v.relZ < 35;

      // Subtle traffic spray mist in Stormy Rain mode (High graphics)
      if (game.activeWeather === 'rain' && isHighGfx && v.relZ < -2 && v.relZ > -58 && Math.random() < 0.04) {
        emitMistParticle(v.x + curveX + (Math.random() > 0.5 ? v.halfWidth : -v.halfWidth) * 0.8, 0.25, v.relZ + v.halfLength, 0xcbd5e1, 0.9, 0.2, 6);
      }

      // Strict Player-ONLY physical collision check (AI bot crashes NEVER trigger visor crack, shake, or SFX!)
      const dx = Math.abs(game.playerX - v.x);
      const dz = Math.abs(v.relZ);
      const hitX = playerHalfW + v.halfWidth * 0.90;
      const hitZ = playerHalfL + v.halfLength * 0.90;

      if (v.active && v.mesh.visible && game.phase === 'racing' && !game.paused && game.speed > 0.5 && dx < hitX && dz < hitZ) {
        if (!game.isCrashed && game.invulnTimer <= 0 && game.crashHoldTimer <= 0 && v.hitCooldown <= 0) {
          // Realistic Crash Skid, Fall & Sparks (~1.48s low-side topple ±78°, 3-5m asphalt slide, sparks -> 0 km/h respawn)
          const pushDir = game.playerX >= v.x ? 1 : -1;
          game.isCrashed = true;
          game.crashDir = pushDir;
          game.crashTilt = pushDir * 1.36;
          game.crashYawTarget = pushDir * 0.42;
          game.crashSkidSpeed = Math.min(7.2, Math.max(4.4, game.speed * 0.24));
          game.speed = game.crashSkidSpeed;
          game.lastGear = 1;
          game.shakeTrauma = 1.0;
          game.crashHoldTimer = 1.48;
          game.visorCrackTimer = 1.48;
          game.crashCount += 1;
          v.hitCooldown = 2.4;
          v.nearMissed = true;

          emitAsphaltSkidSparks(game.playerX, pushDir);
          setVisorCrackVisible(true);
          elCrashVignette.style.opacity = '1';
          window.setTimeout(() => { elCrashVignette.style.opacity = '0'; }, 420);
          audio.playCrash();
          break; // Trigger strictly ONE collision event
        }
      } else if (!v.nearMissed && game.speed >= NEAR_MISS_MIN_SPEED && v.relZ > -0.6 && v.relZ < hitZ + 2.2) {
        if (dx < hitX + NEAR_MISS_LATERAL_PAD && dx >= hitX - 0.05) {
          v.nearMissed = true;
          game.score += 100;
          game.nearMissCount += 1;
          game.nitro = Math.min(100, game.nitro + 20);
          triggerNearMissPopup();
          audio.playNearMiss();
        }
      }
    }

    audio.updateEngine(THREE.MathUtils.clamp(game.speed / bikeStats.baseMaxSpeed, 0, 1.25), isBoosting, true, dt, currentGear);

    // Seamless Lap 1 -> Lap 2 transition (Room Match 2-lap 5,000m format)
    const newLap = Math.min(game.totalLaps, Math.floor(game.distance / game.lapDistance) + 1);
    if (newLap > game.currentLap && game.distance < game.totalRaceDistance) {
      game.currentLap = newLap;
      document.getElementById('hud-lap-badge')!.textContent = `LAP ${game.currentLap} / ${game.totalLaps}`;
      triggerNearMissPopup(`LAP ${game.currentLap} / ${game.totalLaps}`, game.currentLap === game.totalLaps ? 'FINAL LAP — PUSH TO FINISH!' : 'KEEP RACING!', true);
      audio.playCountdownBeep(true);
      if (game.currentLap === game.totalLaps) {
        drawFinishBannerCanvas(`FINISH · ${game.lapDistance}M`, '#fbbf24');
        game.lastBannerLap = game.currentLap;
      }
    }

    if (game.distance >= game.totalRaceDistance) {
      game.distance = game.totalRaceDistance;
      game.playerFinishTime = game.elapsedTime;
      game.phase = 'finished';
      game.isCrashed = false;
      setVisorCrackVisible(false);
      audio.playFinish();
      syncTouchVisibility();
      handleRaceFinish();
    }
  } else if (game.phase === 'countdown') {
    // 3-2-1-GO Launch Countdown with engine revving & crisp beeps
    game.countdownTimer -= dt;
    const stepNum = Math.ceil(game.countdownTimer);
    if (stepNum < game.lastCountdownTick && stepNum >= 1) {
      game.lastCountdownTick = stepNum;
      elCountdownText.textContent = String(stepNum);
      elCountdownText.classList.remove('is-go');
      audio.playCountdownBeep(false);
    }
    if (game.countdownTimer <= 0.45 && game.lastCountdownTick > 0) {
      game.lastCountdownTick = 0;
      elCountdownText.textContent = 'GO!';
      elCountdownText.classList.add('is-go');
      audio.playCountdownBeep(true);
    }
    if (game.countdownTimer <= 0) {
      elCountdownOverlay.classList.add('hidden');
      game.phase = 'racing';
      // Launch cleanly from 0 km/h through real 6-gear acceleration!
      game.speed = 0;
      game.lastGear = 1;
      syncTouchVisibility();
    }
    playerBike.root.position.set(game.playerX, Math.sin(performance.now() * 0.03) * 0.008, 0);
    playerBike.leanGroup.rotation.set(0, 0, 0);
    playerBike.riderGroup.visible = true;
    playerBike.riderHeadGroup.visible = game.cameraMode !== 'cockpit';
    for (let i = 0; i < botRacers.length; i++) {
      const b = botRacers[i];
      b.bike.root.position.set(b.x, 0, 0);
      b.bike.root.rotation.y = 0;
    }
    for (let i = 0; i < trafficPool.length; i++) {
      const v = trafficPool[i];
      v.mesh.position.set(v.x, 0, v.relZ);
      v.mesh.rotation.y = 0;
    }
    audio.updateEngine(0.18, false, true, dt, 1);
  } else {
    // Finished coast down
    game.speed = Math.max(0, game.speed - 22 * dt);
    game.distance += game.speed * dt;
    game.leanAngle = THREE.MathUtils.damp(game.leanAngle, 0, 6, dt);
    game.pitchAngle = THREE.MathUtils.damp(game.pitchAngle, 0, 6, dt);
    playerBike.leanGroup.rotation.z = game.leanAngle;
    playerBike.leanGroup.rotation.x = game.pitchAngle;
    playerBike.leanGroup.visible = true;
    playerBike.riderGroup.visible = true;
    playerBike.riderHeadGroup.visible = game.cameraMode !== 'cockpit';
    for (let f = 0; f < playerBike.nitroFlames.length; f++) playerBike.nitroFlames[f].visible = false;
    elNitroVignette.style.opacity = '0';
    updateBots(dt);
    audio.updateEngine(0, false, false, dt);
  }

  // Bend continuous asphalt & shoulder lines along dynamic highway curve
  updateCurvedRoadGeometry(game.curveStrength);

  // Update highway segments, asphalt scrolling, layered mountain chunks, distance markers, and 3000m finish gantry
  const totalCycle = SEGMENT_LEN * SEGMENT_COUNT;
  for (let i = 0; i < highwaySegments.length; i++) {
    const seg = highwaySegments[i];
    const raw = (i * SEGMENT_LEN - game.distance) % totalCycle;
    const wrapped = ((raw % totalCycle) + totalCycle) % totalCycle;
    const sz = 25 - wrapped;
    seg.position.z = sz;
    seg.position.x = getRoadCurveOffset(sz, game.curveStrength);
    seg.rotation.y = -Math.atan(getRoadCurveSlope(sz, game.curveStrength));
  }
  for (let c = 0; c < mountainChunks.length; c++) {
    const mRaw = (c * MOUNTAIN_CYCLE - game.distance) % (MOUNTAIN_CYCLE * 2);
    const mWrapped = ((mRaw % (MOUNTAIN_CYCLE * 2)) + MOUNTAIN_CYCLE * 2) % (MOUNTAIN_CYCLE * 2);
    const mz = 40 - mWrapped;
    // Match the TRUE highway curve offset so mountains/dunes/towers NEVER clip the road or guardrails
    const mCurveX = getRoadCurveOffset(Math.min(0, mz - MOUNTAIN_CYCLE * 0.25), game.curveStrength);
    mountainChunks[c].hills.position.z = mz;
    mountainChunks[c].peaks.position.z = mz;
    mountainChunks[c].hills.position.x = mCurveX;
    mountainChunks[c].peaks.position.x = mCurveX;
    if (mountainChunks[c].trunks) {
      mountainChunks[c].trunks.position.z = mz;
      mountainChunks[c].trunks.position.x = mCurveX;
      mountainChunks[c].crowns.position.z = mz;
      mountainChunks[c].crowns.position.x = mCurveX;
    }
    citySkylineChunks[c].a.position.z = mz;
    citySkylineChunks[c].b.position.z = mz;
    citySkylineChunks[c].a.position.x = mCurveX;
    citySkylineChunks[c].b.position.x = mCurveX;
    if (citySkylineChunks[c].c) {
      citySkylineChunks[c].c.position.z = mz;
      citySkylineChunks[c].c.position.x = mCurveX;
    }
    desertChunks[c].a.position.z = mz;
    desertChunks[c].b.position.z = mz;
    desertChunks[c].a.position.x = mCurveX;
    desertChunks[c].b.position.x = mCurveX;
    snowMountainChunks[c].a.position.z = mz;
    snowMountainChunks[c].b.position.z = mz;
    snowMountainChunks[c].a.position.x = mCurveX;
    snowMountainChunks[c].b.position.x = mCurveX;
  }

  // Highway Tunnels positioned smoothly along the road curve (extended view distance!)
  for (let t = 0; t < tunnelSegs.length; t++) {
    const ts = tunnelSegs[t];
    const relZ = -(ts.userData.worldDist - game.distance);
    ts.visible = relZ > -1150 && relZ < 45;
    if (ts.visible) {
      ts.position.z = relZ;
      ts.position.x = getRoadCurveOffset(relZ, game.curveStrength);
      ts.rotation.y = -Math.atan(getRoadCurveSlope(relZ, game.curveStrength));
    }
  }
  const asphaltScrollOffset = (game.distance * (ASPHALT_REPEAT_Y / ROAD_LEN)) % 1;
  asphaltTex.offset.y = (game.distance * 0.055) % 1;
  if (realAsphaltColorTex) realAsphaltColorTex.offset.y = asphaltScrollOffset;
  if (realAsphaltNormalTex) realAsphaltNormalTex.offset.y = asphaltScrollOffset;
  if (terrainMat.map) {
    terrainMat.map.offset.y = (game.distance * 0.05) % 1;
  }

  // Lap-relative distance markers (supports up to 5000m & 2-Lap Room Match)
  const lapBaseDist = (Math.min(game.totalLaps, Math.floor(Math.max(0, game.distance - 0.1) / game.lapDistance) + 1) - 1) * game.lapDistance;
  const lapProgressDist = game.distance - lapBaseDist;
  for (let i = 0; i < distanceMarkers.length; i++) {
    const m = distanceMarkers[i];
    if (m.userData.worldDist >= game.lapDistance) {
      m.visible = false;
      continue;
    }
    const relZ = -(m.userData.worldDist - lapProgressDist);
    m.visible = relZ > -1150 && relZ < 25;
    if (m.visible) {
      m.position.z = relZ;
      m.position.x = getRoadCurveOffset(relZ, game.curveStrength);
      m.rotation.y = -Math.atan(getRoadCurveSlope(relZ, game.curveStrength));
    }
  }

  // Upcoming Lap / Finish Gantry (shows at 5000m for Lap 1->2 & final finish!)
  const upcomingGantryDist = Math.min(game.totalRaceDistance, (Math.floor(game.distance / game.lapDistance) + 1) * game.lapDistance);
  const finishRelZ = -(upcomingGantryDist - game.distance);
  finishAssembly.visible = finishRelZ > -1150 && finishRelZ < 60;
  if (finishAssembly.visible) {
    finishAssembly.position.z = finishRelZ;
    finishAssembly.position.x = getRoadCurveOffset(finishRelZ, game.curveStrength);
    finishAssembly.rotation.y = -Math.atan(getRoadCurveSlope(finishRelZ, game.curveStrength));
  }

  // Gentle Falling Snow Particles (Snow Valley biome)
  if (snowSystem.visible) {
    const sAttr = snowGeo.attributes.position;
    const sArr = sAttr.array;
    const dzSnow = (game.speed * 0.42 + 2.6) * dt;
    const dySnow = 3.2 * dt;
    const tNow = performance.now() * 0.0018;
    for (let i = 0; i < SNOW_COUNT; i++) {
      const idx = i * 3;
      sArr[idx] += Math.sin(tNow + i * 0.7) * 0.9 * dt;
      sArr[idx + 1] -= dySnow;
      sArr[idx + 2] += dzSnow;
      if (sArr[idx + 1] < 0 || sArr[idx + 2] > 10) {
        sArr[idx] = game.playerX + (Math.random() - 0.5) * 44;
        sArr[idx + 1] = 11 + Math.random() * 4;
        sArr[idx + 2] = -46 + Math.random() * 38;
      }
    }
    sAttr.needsUpdate = true;
  }

  // Update Rain Particles & subtle Lightning Flashes + Thunder in Stormy Rain mode
  if (rainSystem.visible) {
    const posAttr = rainGeo.attributes.position;
    const arr = posAttr.array;
    const dzRain = (game.speed * 0.9 + 10) * dt;
    const dyRain = 30 * dt;
    const dxRain = -4.2 * dt;
    for (let i = 0; i < RAIN_COUNT; i++) {
      const idx = i * 6;
      arr[idx] += dxRain;
      arr[idx + 1] -= dyRain;
      arr[idx + 2] += dzRain;
      arr[idx + 3] += dxRain;
      arr[idx + 4] -= dyRain;
      arr[idx + 5] += dzRain;
      if (arr[idx + 1] < 0 || arr[idx + 2] > 10) {
        const rx = game.playerX + (Math.random() - 0.5) * 36;
        const ry = 10 + Math.random() * 5;
        const rz = -44 + Math.random() * 40;
        arr[idx] = rx;
        arr[idx + 1] = ry;
        arr[idx + 2] = rz;
        arr[idx + 3] = rx - 0.14;
        arr[idx + 4] = ry - 1.15;
        arr[idx + 5] = rz + 0.52;
      }
    }
    posAttr.needsUpdate = true;

    game.lightningTimer -= dt;
    if (game.lightningTimer <= 0) {
      game.lightningTimer = 7 + Math.random() * 8;
      // Subtle ambient sky flash in Stormy Rain (never looks like shattered glass!)
      elLightningFlash.style.opacity = '0.22';
      hemiLight.intensity = 1.55;
      setTimeout(() => {
        elLightningFlash.style.opacity = '0';
        if (game.phase !== 'lobby' && game.activeWeather === 'rain') {
          hemiLight.intensity = game.activeBiome === 'snow' ? 0.68 : 0.56;
        }
      }, 95);
      audio.playThunder();
    }
  }

  // Update Exhaust Flame Particles
  for (let i = 0; i < EXHAUST_COUNT; i++) {
    const p = exhaustParticles[i];
    if (!p.mesh.visible) continue;
    p.life -= dt;
    if (p.life <= 0) {
      p.mesh.visible = false;
      continue;
    }
    p.mesh.position.x += p.vx * dt;
    p.mesh.position.y += p.vy * dt;
    p.mesh.position.z += p.vz * dt;
  }

  // Update Brake Smoke & Water Spray Mist Particles
  for (let i = 0; i < MIST_COUNT; i++) {
    const p = mistParticles[i];
    if (!p.sprite.visible) continue;
    p.life -= dt;
    if (p.life <= 0) {
      p.sprite.visible = false;
      continue;
    }
    const t = 1 - p.life / p.maxLife;
    p.sprite.position.x += p.vx * dt;
    p.sprite.position.y += p.vy * dt;
    p.sprite.position.z += p.vz * dt;
    const sc = p.baseScale * (1 + t * 1.45);
    p.sprite.scale.set(sc, sc, 1);
    p.mat.opacity *= 0.92;
  }

  // Update Crash Sparks
  for (let i = 0; i < SPARK_COUNT; i++) {
    const s = sparks[i];
    if (!s.mesh.visible) continue;
    s.life -= dt;
    if (s.life <= 0) {
      s.mesh.visible = false;
      continue;
    }
    s.vy -= 18 * dt;
    s.mesh.position.x += s.vx * dt;
    s.mesh.position.y = Math.max(0.05, s.mesh.position.y + s.vy * dt);
    s.mesh.position.z += s.vz * dt;
  }

  // Closer, tightly-locked 3D Chase Camera (zero side-swing lag + 58° -> 72° dynamic speed FOV!)
  const speedRatio = THREE.MathUtils.clamp(game.speed / bikeStats.baseMaxSpeed, 0, 1);
  const boostFovPunch = isBoosting ? 3.0 : 0;
  const inCockpit = game.cameraMode === 'cockpit';
  const targetFov = inCockpit ? (62 + speedRatio * 12 + boostFovPunch) : (58 + speedRatio * 14 + boostFovPunch);
  camera.fov = THREE.MathUtils.damp(camera.fov, targetFov, 6.0, dt);
  camera.updateProjectionMatrix();

  // Completely HIDE player's entire rider mesh in 1st-person view so helmet/head NEVER blocks the road!
  playerBike.riderGroup.visible = !inCockpit;
  playerBike.riderHeadGroup.visible = !inCockpit;
  if (playerBike.glbRacer) playerBike.glbRacer.setHeadVisible(!inCockpit);

  // Brief invulnerability blink effect (~1.55s) on post-crash respawn so player doesn't immediately re-crash
  if (game.invulnTimer > 0 && game.crashHoldTimer <= 0) {
    playerBike.leanGroup.visible = Math.floor(game.invulnTimer * 14) % 2 === 0;
  } else {
    playerBike.leanGroup.visible = true;
  }

  if (inCockpit) {
    playerBike.root.updateMatrixWorld(true);
    _vec3A.copy(playerBike.cockpitAnchorLocal);
    playerBike.leanGroup.localToWorld(_vec3A);
    camera.position.copy(_vec3A);
  } else {
    // Tightly lock camera directly behind rider's back (zero sluggish side-swing drift!)
    // Closer & slightly lower framing (~28% closer Z) for immersive Kawasaki Ninja H2 presence
    camera.position.x = THREE.MathUtils.damp(camera.position.x, game.playerX, 32, dt);
    camera.position.y = THREE.MathUtils.damp(camera.position.y, 1.72 - speedRatio * 0.14 + game.suspOffsetY * 0.25, 10, dt);
    camera.position.z = THREE.MathUtils.damp(camera.position.z, 3.55 - speedRatio * 0.35, 8.5, dt);
  }

  if (game.shakeTrauma > 0) {
    game.shakeTrauma = Math.max(0, game.shakeTrauma - dt * 2.4);
    const shakeMag = game.shakeTrauma * game.shakeTrauma * 0.42;
    camera.position.x += (Math.random() - 0.5) * shakeMag;
    camera.position.y += (Math.random() - 0.5) * shakeMag * 0.7;
  }

  const lookCurveX = getRoadCurveOffset(-24, game.curveStrength) * 0.85;
  if (inCockpit) {
    _vec3A.copy(playerBike.cockpitLookLocal);
    playerBike.leanGroup.localToWorld(_vec3A);
    _vec3A.x += lookCurveX + game.steerVel * 0.14;
    camera.lookAt(_vec3A);
    camera.rotateZ(-game.leanAngle * 0.42);
  } else {
    // Keep lookAt centered straight ahead down the rider's spine with subtle horizon roll into turns
    const targetCamRoll = THREE.MathUtils.clamp(-game.leanAngle * 0.115, -0.06, 0.06);
    game.camRoll = THREE.MathUtils.damp(game.camRoll, targetCamRoll, 7.5, dt);
    _vec3A.set(game.playerX + lookCurveX * 0.55, 1.12 + game.pitchAngle * 0.35, -18);
    camera.lookAt(_vec3A);
    camera.rotateZ(game.camRoll);
  }

  drawSpeedLines(speedRatio, isBoosting);
  // Throttle DOM/HUD updates to ~16 Hz (60ms) to keep render loop silky-smooth at 60 FPS
  hudAccum += dt;
  if (hudAccum >= 0.06) {
    hudAccum = 0;
    updateHud(bikeStats);
  }
}

let hudAccum = 0;
function updateHud(bikeStats: any) {
  const kmh = Math.round(game.speed * 3.6);
  elSpeed.textContent = String(kmh);
  elSpeed.classList.toggle('boosting', input.boost && game.nitro > 1 && !input.down && game.phase === 'racing');

  const gear = kmh < 5 ? 'N' : String(Math.min(6, Math.max(1, Math.ceil(kmh / 48))));
  elGear.textContent = gear;
  const rpmPct = Math.min(100, (kmh / bikeStats.nitroMaxKmh) * 100);
  elRpmFill.style.width = `${rpmPct}%`;
  if (elRpmPct) elRpmPct.textContent = `${Math.round(rpmPct)}%`;
  if (elRpmArc) elRpmArc.style.strokeDashoffset = String(220 - (220 * rpmPct) / 100);

  elNitroPct.textContent = `${Math.round(game.nitro)}%`;
  elNitroFill.style.width = `${game.nitro}%`;

  // Lap-relative distance bar & progress dots (handles 1-lap scaled & 2-lap Room Match)
  const lapDistShown = game.distance >= game.totalRaceDistance
    ? game.lapDistance
    : (game.distance % game.lapDistance);
  const distClamped = Math.min(game.lapDistance, Math.round(lapDistShown));
  elDistance.textContent = distClamped.toLocaleString();
  elProgressFill.style.width = `${(distClamped / game.lapDistance) * 100}%`;
  elTimer.textContent = formatTime(game.elapsedTime);

  // Update 4-racer mini-map dots (total race progress)
  elDotPlayer.style.left = `${Math.min(100, (Math.min(game.totalRaceDistance, game.distance) / game.totalRaceDistance) * 100)}%`;
  for (let i = 0; i < botRacers.length; i++) {
    const pct = Math.min(100, (Math.min(game.totalRaceDistance, botRacers[i].distance) / game.totalRaceDistance) * 100);
    elBotDots[i].style.left = `${pct}%`;
  }

  // Update live rank
  const standings = computeLiveStandings();
  const rankIdx = standings.findIndex((r) => r.isPlayer);
  game.liveRank = rankIdx + 1;
  elRank.innerHTML = `${formatOrdinal(game.liveRank)} <span>/ 4</span>`;

  elScore.textContent = game.score.toLocaleString();
  elNearMisses.textContent = `${game.nearMissCount} near ${game.nearMissCount === 1 ? 'miss' : 'misses'}`;
}

function handleRaceFinish() {
  const standings = computeLiveStandings();
  const playerPos = standings.findIndex((r) => r.isPlayer) + 1;

  playerData.stats.totalRaces += 1;
  if (playerPos === 1) playerData.stats.totalWins += 1;
  if (game.score > (playerData.stats.bestNearMissScore || 0)) {
    playerData.stats.bestNearMissScore = game.score;
  }

  // Position rewards + Near-Miss bonus (Ranked Mode also awards Rank Points)
  const posRewards: Record<number, { xp: number; coins: number; tokens: number; rp: number }> = {
    1: { xp: 180, coins: 250, tokens: 3, rp: 45 },
    2: { xp: 135, coins: 175, tokens: 2, rp: 25 },
    3: { xp: 100, coins: 120, tokens: 1, rp: 10 },
    4: { xp: 75, coins: 80, tokens: 1, rp: 5 },
  };
  const base = posRewards[playerPos] || posRewards[4];
  const nearMissXp = game.nearMissCount * 15;
  const nearMissCoins = game.nearMissCount * 20;
  const nearMissToken = game.nearMissCount >= 5 ? 1 : 0;

  const modeMult = game.activeMode === 'room' ? 1.35 : 1.0;
  const earnedXp = Math.round((base.xp + nearMissXp) * modeMult);
  const earnedCoins = Math.round((base.coins + nearMissCoins) * modeMult);
  const earnedTokens = base.tokens + nearMissToken;
  const earnedRp = game.activeMode === 'ranked' ? base.rp : 0;

  playerData.xp += earnedXp;
  playerData.coins += earnedCoins;
  playerData.tokens += earnedTokens;
  playerData.rankPoints = (playerData.rankPoints || 0) + earnedRp;

  // Level-Up check (1..100) + bonus rewards per level-up
  let leveledUp = 0;
  let levelUpBonusCoins = 0;
  let levelUpBonusTokens = 0;
  while (playerData.level < 100 && playerData.xp >= xpNeededForLevel(playerData.level)) {
    playerData.xp -= xpNeededForLevel(playerData.level);
    playerData.level += 1;
    leveledUp += 1;
    const bCoins = 100 + playerData.level * 25;
    const bTokens = playerData.level % 5 === 0 ? 3 : 2;
    playerData.coins += bCoins;
    playerData.tokens += bTokens;
    levelUpBonusCoins += bCoins;
    levelUpBonusTokens += bTokens;
  }
  if (playerData.level >= 100) {
    playerData.xp = 0;
  }

  savePlayerData();
  syncCloudIfSignedIn();
  syncProfileUI();

  const modeLabel = game.activeMode === 'room' ? 'ROOM MATCH · 2 LAPS' : (game.activeMode === 'classic' ? 'CLASSIC' : 'RANKED');
  const biomeName = getBiomeInfo(game.activeBiome).name;
  // Populate Finish Modal
  document.getElementById('finish-title')!.textContent = `${formatOrdinal(playerPos)} Place Finish`;
  document.getElementById('finish-kicker')!.textContent = `${modeLabel} · ${biomeName}`;

  const standingsEl = document.getElementById('finish-standings')!;
  standingsEl.innerHTML = '';
  standings.forEach((r, idx) => {
    const pos = idx + 1;
    const timeStr = r.finished
      ? formatTime(r.finishTime)
      : formatTime(game.playerFinishTime + (game.totalRaceDistance - r.distance) / Math.max(r.speed, 35));
    const row = document.createElement('div');
    row.className = `standing-row ${r.isPlayer ? 'is-player' : ''}`;
    row.innerHTML = `
      <div class="standing-left">
        <span class="standing-pos">${formatOrdinal(pos)}</span>
        <span class="legend-swatch" style="background:${r.dotHex};"></span>
        <span>${r.isPlayer ? playerData.playerName : r.name}</span>
      </div>
      <span>${timeStr}</span>
    `;
    standingsEl.appendChild(row);
  });

  document.getElementById('reward-rp')!.textContent = game.activeMode === 'ranked' ? `+${earnedRp}` : '—';
  document.getElementById('reward-xp')!.textContent = `+${earnedXp}`;
  document.getElementById('reward-coins')!.textContent = `+${earnedCoins}`;
  document.getElementById('reward-tokens')!.textContent = `+${earnedTokens}`;

  document.getElementById('stat-score')!.textContent = game.score.toLocaleString();
  document.getElementById('stat-time')!.textContent = formatTime(game.playerFinishTime);
  document.getElementById('stat-top-speed')!.textContent = `${Math.round(game.topSpeedKmh)} km/h`;
  document.getElementById('stat-misses-crashes')!.textContent = `${game.nearMissCount} / ${game.crashCount}`;

  elFinishModal.classList.remove('hidden');

  if (leveledUp > 0) {
    document.getElementById('levelup-title')!.textContent = `Level ${playerData.level} Reached`;
    document.getElementById('levelup-desc')!.textContent =
      `You gained ${leveledUp === 1 ? 'a new level' : `${leveledUp} levels`}! Rival AI bots will now race faster and dodge traffic smarter.`;
    document.getElementById('levelup-coins')!.textContent = `+${levelUpBonusCoins}`;
    document.getElementById('levelup-tokens')!.textContent = `+${levelUpBonusTokens}`;
    elLevelUpModal.classList.remove('hidden');
  }
}

// =========================================================================
// 10. RESIZE, CONTEXT LOSS & SOFTWARE-WEBGL PACED LOOP
// =========================================================================
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 1.5));
  resizeSpeedLinesCanvas();
}, winSig);

window.addEventListener('beforeunload', savePlayerData, winSig);

canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
}, winSig);

let frameId = 0;
let lastTime = performance.now();

function afterDraw(cb: () => void) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (gl && typeof gl.fenceSync === 'function') {
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (state === gl.UNSIGNALED) {
        frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.setTimeout(cb, 80);
      }
    };
    frameId = window.setTimeout(poll, 5);
  } else {
    frameId = window.setTimeout(cb, 80);
  }
}

// Ensure renderer canvas is mounted, sized, visible behind HUD, and rendering immediately
if (!renderer.domElement.parentNode) {
  document.body.prepend(renderer.domElement);
}
renderer.domElement.style.display = 'block';
renderer.domElement.style.zIndex = '0';
renderer.setSize(window.innerWidth, window.innerHeight);

let lastLoopErrorMsg = '';
function tick() {
  if (disposed) return;
  const now = performance.now();
  const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
  lastTime = now;

  try {
    updateSimulation(dt);
    renderer.render(scene, camera);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== lastLoopErrorMsg) {
      lastLoopErrorMsg = msg;
      console.error('Render loop error recovered:', err);
    }
  }

  if (isSoftwareGl) {
    afterDraw(tick);
  } else {
    frameId = requestAnimationFrame(tick);
  }
}

try {
  if (!isSoftwareGl && typeof renderer.compile === 'function') {
    renderer.compile(scene, camera);
  }
} catch (err) {
  console.warn('renderer.compile skipped:', err);
}
tick();

// Clean teardown returned for React useEffect unmount (prevents memory & listener leaks!)
return () => {
  disposed = true;
  if (isSoftwareGl) window.clearTimeout(frameId);
  else cancelAnimationFrame(frameId);
  window.clearInterval(countdownTickerId);
  cleanupCtrl.abort();
  try {
    authUnsub();
    roomSync.destroy();
  } catch {}
  try {
    scene.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry && typeof m.geometry.dispose === 'function') m.geometry.dispose();
      if (m.material) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        mats.forEach((mat) => {
          if (mat && typeof mat.dispose === 'function') mat.dispose();
        });
      }
    });
    if (pmremGenerator) pmremGenerator.dispose();
    if (cachedHdriEnvTex) cachedHdriEnvTex.dispose();
    if (cachedHdriBgTex) cachedHdriBgTex.dispose();
    if (realAsphaltColorTex) realAsphaltColorTex.dispose();
    if (realAsphaltNormalTex) realAsphaltNormalTex.dispose();
    renderer.dispose();
  } catch {}
  initialized = false;
};
}
