/**
 * Online Multiplayer Room Sync powered by Firebase Realtime Database (rooms/{roomCode})
 * with automatic offline BroadcastChannel fallback for local multi-tab testing.
 * - Uses 6-char uppercase alphanumeric room codes (e.g., ASR42X)
 * - Syncs countdown using .info/serverTimeOffset + ServerValue.TIMESTAMP
 * - Throttles live race telemetry writes to ~10 Hz (every 100ms)
 * - Cleans up onDisconnect().remove() & all onValue() listeners on leave/unmount
 */

import {
  get,
  onDisconnect,
  onValue,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
  type Unsubscribe,
} from 'firebase/database';
import { rtdb } from '../firebase.ts';

export interface RoomPlayer {
  id: string;
  name: string;
  photoURL?: string | null;
  swatch: string;
  bike: string;
  isHost: boolean;
  ready: boolean;
  progress: number;
  laneX: number;
  speed: number;
  finished: boolean;
  finishTime: number;
  lastUpdate: number;
}

export interface RoomState {
  code: string;
  hostId: string;
  biome: string;
  weather: string;
  laps: number;
  targetDistance: number;
  status: 'waiting' | 'racing' | 'finished';
  startTime: number | null;
  createdAt: number;
  autoFillBots: boolean;
  players: RoomPlayer[];
  started: boolean;
  updatedAt: number;
  online: boolean;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(): string {
  let suffix = '';
  for (let i = 0; i < 3; i++) {
    suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `ASR${suffix}`;
}

export function normalizeRoomCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  if (cleaned.length <= 3) return `ASR${cleaned}`;
  return cleaned.slice(0, 6);
}

export function buildInviteUrl(code: string): string {
  return `${window.location.origin}?room=${encodeURIComponent(code)}`;
}

export function makeLocalPlayerId(): string {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

interface RtdbRoomPayload {
  hostId?: string;
  map?: string;
  weather?: string;
  laps?: number;
  targetDistance?: number;
  status?: 'waiting' | 'racing' | 'finished';
  startTime?: number;
  createdAt?: number;
  autoFillBots?: boolean;
  players?: Record<string, {
    name?: string;
    photoURL?: string | null;
    swatch?: string;
    bike?: string;
    ready?: boolean;
    progress?: number;
    laneX?: number;
    speed?: number;
    finished?: boolean;
    finishTime?: number;
    lastUpdate?: number;
  }>;
}

type LocalBcMsg =
  | { type: 'ROOM_STATE'; state: RoomState }
  | { type: 'JOIN_REQUEST'; player: RoomPlayer }
  | { type: 'SET_READY'; playerId: string; ready: boolean }
  | { type: 'LEAVE'; playerId: string }
  | { type: 'START_MATCH'; state: RoomState }
  | { type: 'TELEMETRY'; playerId: string; progress: number; laneX: number; speed: number; finished: boolean; finishTime: number };

export class RoomSyncSession {
  private state: RoomState | null = null;
  private selfId = '';
  private isHost = false;
  private usingRtdb = false;
  private roomUnsub: Unsubscribe | null = null;
  private offsetUnsub: Unsubscribe | null = null;
  private serverTimeOffset = 0;
  private channel: BroadcastChannel | null = null;
  private lastTelemetryWrite = 0;
  private startedDispatched = false;

  private onStateCb: ((state: RoomState) => void) | null = null;
  private onStartCb: ((state: RoomState) => void) | null = null;
  private onErrorCb: ((msg: string) => void) | null = null;

  constructor() {
    this.subscribeServerTimeOffset();
  }

  private subscribeServerTimeOffset(): void {
    try {
      const offsetRef = ref(rtdb, '.info/serverTimeOffset');
      this.offsetUnsub = onValue(
        offsetRef,
        (snap) => {
          const val = snap.val();
          if (typeof val === 'number' && Number.isFinite(val)) {
            this.serverTimeOffset = val;
          }
        },
        () => {}
      );
    } catch {
      // Offline fallback keeps offset at 0
    }
  }

  public getServerNow(): number {
    return Date.now() + this.serverTimeOffset;
  }

  public onState(cb: (state: RoomState) => void): void {
    this.onStateCb = cb;
  }

  public onMatchStart(cb: (state: RoomState) => void): void {
    this.onStartCb = cb;
  }

  public onError(cb: (msg: string) => void): void {
    this.onErrorCb = cb;
  }

  public getState(): RoomState | null {
    return this.state;
  }

  public getSelfId(): string {
    return this.selfId;
  }

  public isHostPlayer(): boolean {
    return this.isHost;
  }

  public getRemotePlayers(): RoomPlayer[] {
    if (!this.state) return [];
    return this.state.players.filter((p) => p.id !== this.selfId);
  }

  private emitState(): void {
    if (this.state && this.onStateCb) {
      this.onStateCb(this.state);
    }
  }

  private mapRtdbPayload(code: string, data: RtdbRoomPayload): RoomState {
    const playersObj = data.players || {};
    const hostId = String(data.hostId || '');
    const players: RoomPlayer[] = Object.entries(playersObj).map(([uid, p]) => ({
      id: uid,
      name: String(p?.name || 'RACER'),
      photoURL: p?.photoURL ?? null,
      swatch: String(p?.swatch || '#00e639'),
      bike: String(p?.bike || 'kawasaki_green'),
      isHost: uid === hostId,
      ready: Boolean(p?.ready || uid === hostId),
      progress: Number(p?.progress) || 0,
      laneX: Number(p?.laneX) || 0,
      speed: Number(p?.speed) || 0,
      finished: Boolean(p?.finished),
      finishTime: Number(p?.finishTime) || 0,
      lastUpdate: Number(p?.lastUpdate) || 0,
    }));
    // Keep Host first
    players.sort((a, b) => (a.isHost === b.isHost ? 0 : a.isHost ? -1 : 1));
    const status = data.status === 'racing' || data.status === 'finished' ? data.status : 'waiting';
    return {
      code,
      hostId,
      biome: String(data.map || 'nature'),
      weather: String(data.weather || 'sunset'),
      laps: Math.max(1, Math.min(3, Number(data.laps) || 2)),
      targetDistance: Number(data.targetDistance) || 5000,
      status,
      startTime: typeof data.startTime === 'number' ? data.startTime : null,
      createdAt: Number(data.createdAt) || Date.now(),
      autoFillBots: data.autoFillBots !== false,
      players,
      started: status === 'racing',
      updatedAt: Date.now(),
      online: true,
    };
  }

  private attachRtdbListener(code: string): void {
    this.detachRtdbListener();
    const roomRef = ref(rtdb, `rooms/${code}`);
    this.roomUnsub = onValue(
      roomRef,
      (snap) => {
        if (!snap.exists()) {
          if (!this.isHost && this.state) {
            this.onErrorCb?.('Room was closed by host.');
          }
          return;
        }
        const payload = snap.val() as RtdbRoomPayload;
        const mapped = this.mapRtdbPayload(code, payload);
        this.state = mapped;
        this.emitState();
        if (mapped.status === 'racing' && !this.startedDispatched) {
          this.startedDispatched = true;
          this.onStartCb?.(mapped);
        }
      },
      () => {
        this.onErrorCb?.('Realtime connection lost — using local fallback.');
      }
    );
  }

  private detachRtdbListener(): void {
    if (this.roomUnsub) {
      this.roomUnsub();
      this.roomUnsub = null;
    }
  }

  private openBroadcastFallback(code: string): void {
    this.closeBroadcast();
    if (typeof BroadcastChannel === 'undefined') return;
    this.channel = new BroadcastChannel(`asphalt_room_${code}`);
    this.channel.onmessage = (ev: MessageEvent<LocalBcMsg>) => {
      const msg = ev.data;
      if (!msg || !msg.type) return;
      if (this.isHost && this.state) {
        if (msg.type === 'JOIN_REQUEST') {
          if (!this.state.players.some((p) => p.id === msg.player.id) && this.state.players.length < 4) {
            this.state.players.push({ ...msg.player, isHost: false, ready: false });
          }
          this.postLocal({ type: 'ROOM_STATE', state: this.state });
          this.emitState();
        } else if (msg.type === 'SET_READY') {
          const pl = this.state.players.find((x) => x.id === msg.playerId);
          if (pl) pl.ready = msg.ready;
          this.postLocal({ type: 'ROOM_STATE', state: this.state });
          this.emitState();
        } else if (msg.type === 'LEAVE') {
          this.state.players = this.state.players.filter((x) => x.id !== msg.playerId);
          this.postLocal({ type: 'ROOM_STATE', state: this.state });
          this.emitState();
        } else if (msg.type === 'TELEMETRY') {
          const pl = this.state.players.find((x) => x.id === msg.playerId);
          if (pl) {
            pl.progress = msg.progress;
            pl.laneX = msg.laneX;
            pl.speed = msg.speed;
            pl.finished = msg.finished;
            pl.finishTime = msg.finishTime;
            pl.lastUpdate = Date.now();
          }
        }
      } else {
        if (msg.type === 'ROOM_STATE') {
          this.state = msg.state;
          this.emitState();
        } else if (msg.type === 'START_MATCH') {
          this.state = msg.state;
          this.emitState();
          if (!this.startedDispatched) {
            this.startedDispatched = true;
            this.onStartCb?.(msg.state);
          }
        } else if (msg.type === 'TELEMETRY' && this.state) {
          const pl = this.state.players.find((x) => x.id === msg.playerId);
          if (pl) {
            pl.progress = msg.progress;
            pl.laneX = msg.laneX;
            pl.speed = msg.speed;
            pl.finished = msg.finished;
            pl.finishTime = msg.finishTime;
            pl.lastUpdate = Date.now();
          }
        }
      }
    };
  }

  private postLocal(msg: LocalBcMsg): void {
    if (this.channel) {
      try {
        this.channel.postMessage(msg);
      } catch {}
    }
  }

  private closeBroadcast(): void {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  public async createRoom(opts: {
    code: string;
    host: { id: string; name: string; photoURL?: string | null; swatch: string; bike: string };
    biome: string;
    weather: string;
    laps: number;
    targetDistance: number;
    autoFillBots: boolean;
  }): Promise<RoomState> {
    this.selfId = opts.host.id;
    this.isHost = true;
    this.startedDispatched = false;
    const code = normalizeRoomCode(opts.code);
    const localPlayer: RoomPlayer = {
      id: opts.host.id,
      name: opts.host.name,
      photoURL: opts.host.photoURL ?? null,
      swatch: opts.host.swatch,
      bike: opts.host.bike,
      isHost: true,
      ready: true,
      progress: 0,
      laneX: 0,
      speed: 0,
      finished: false,
      finishTime: 0,
      lastUpdate: Date.now(),
    };
    this.state = {
      code,
      hostId: opts.host.id,
      biome: opts.biome,
      weather: opts.weather,
      laps: Math.max(1, Math.min(3, opts.laps)),
      targetDistance: opts.targetDistance,
      status: 'waiting',
      startTime: null,
      createdAt: Date.now(),
      autoFillBots: opts.autoFillBots,
      players: [localPlayer],
      started: false,
      updatedAt: Date.now(),
      online: false,
    };

    try {
      const roomRef = ref(rtdb, `rooms/${code}`);
      await set(roomRef, {
        hostId: opts.host.id,
        map: opts.biome,
        weather: opts.weather,
        laps: this.state.laps,
        targetDistance: opts.targetDistance,
        status: 'waiting',
        createdAt: serverTimestamp(),
        autoFillBots: opts.autoFillBots,
        players: {
          [opts.host.id]: {
            name: opts.host.name,
            photoURL: opts.host.photoURL ?? null,
            swatch: opts.host.swatch,
            bike: opts.host.bike,
            ready: true,
            progress: 0,
            laneX: 0,
            speed: 0,
            finished: false,
            finishTime: 0,
            lastUpdate: Date.now(),
          },
        },
      });
      const selfRef = ref(rtdb, `rooms/${code}/players/${opts.host.id}`);
      onDisconnect(selfRef).remove().catch(() => {});
      this.usingRtdb = true;
      this.state.online = true;
      this.attachRtdbListener(code);
    } catch {
      // Seamless local multi-tab BroadcastChannel fallback if RTDB offline/rules blocked
      this.usingRtdb = false;
      this.state.online = false;
      this.openBroadcastFallback(code);
      this.postLocal({ type: 'ROOM_STATE', state: this.state });
      this.emitState();
    }
    return this.state;
  }

  public async joinRoom(
    rawCode: string,
    player: { id: string; name: string; photoURL?: string | null; swatch: string; bike: string }
  ): Promise<boolean> {
    const code = normalizeRoomCode(rawCode);
    if (!code) {
      this.onErrorCb?.('Enter a valid 6-char Room Code (e.g. ASR42X).');
      return false;
    }
    this.selfId = player.id;
    this.isHost = false;
    this.startedDispatched = false;
    const localPlayer: RoomPlayer = {
      id: player.id,
      name: player.name,
      photoURL: player.photoURL ?? null,
      swatch: player.swatch,
      bike: player.bike,
      isHost: false,
      ready: false,
      progress: 0,
      laneX: 0,
      speed: 0,
      finished: false,
      finishTime: 0,
      lastUpdate: Date.now(),
    };

    try {
      const roomRef = ref(rtdb, `rooms/${code}`);
      const snap = await get(roomRef);
      if (snap.exists()) {
        const data = snap.val() as RtdbRoomPayload;
        const existingCount = Object.keys(data.players || {}).length;
        if (existingCount >= 4 && !(data.players && data.players[player.id])) {
          this.onErrorCb?.('Room is full (max 4 real players).');
          return false;
        }
        const playerRef = ref(rtdb, `rooms/${code}/players/${player.id}`);
        await set(playerRef, {
          name: player.name,
          photoURL: player.photoURL ?? null,
          swatch: player.swatch,
          bike: player.bike,
          ready: false,
          progress: 0,
          laneX: 0,
          speed: 0,
          finished: false,
          finishTime: 0,
          lastUpdate: Date.now(),
        });
        onDisconnect(playerRef).remove().catch(() => {});
        this.usingRtdb = true;
        this.attachRtdbListener(code);
        return true;
      }
      // If room isn't in RTDB yet, fall back to BroadcastChannel for same-PC tab testing
    } catch {
      // Offline / network error -> fall back cleanly
    }

    this.usingRtdb = false;
    this.state = {
      code,
      hostId: '',
      biome: 'nature',
      weather: 'sunset',
      laps: 2,
      targetDistance: 5000,
      status: 'waiting',
      startTime: null,
      createdAt: Date.now(),
      autoFillBots: true,
      players: [localPlayer],
      started: false,
      updatedAt: Date.now(),
      online: false,
    };
    this.openBroadcastFallback(code);
    this.postLocal({ type: 'JOIN_REQUEST', player: localPlayer });
    this.emitState();
    return true;
  }

  public updateSettings(patch: Partial<Pick<RoomState, 'biome' | 'weather' | 'laps' | 'autoFillBots'>>): void {
    if (!this.state || !this.isHost) return;
    if (patch.biome !== undefined) this.state.biome = patch.biome;
    if (patch.weather !== undefined) this.state.weather = patch.weather;
    if (patch.laps !== undefined) this.state.laps = Math.max(1, Math.min(3, patch.laps));
    if (patch.autoFillBots !== undefined) this.state.autoFillBots = patch.autoFillBots;
    if (this.usingRtdb) {
      update(ref(rtdb, `rooms/${this.state.code}`), {
        map: this.state.biome,
        weather: this.state.weather,
        laps: this.state.laps,
        autoFillBots: this.state.autoFillBots,
      }).catch(() => {});
    } else {
      this.postLocal({ type: 'ROOM_STATE', state: this.state });
      this.emitState();
    }
  }

  public setReady(ready: boolean): void {
    if (!this.state) return;
    const me = this.state.players.find((p) => p.id === this.selfId);
    if (me) me.ready = ready;
    if (this.usingRtdb) {
      update(ref(rtdb, `rooms/${this.state.code}/players/${this.selfId}`), {
        ready,
        lastUpdate: Date.now(),
      }).catch(() => {});
    } else if (this.isHost) {
      this.postLocal({ type: 'ROOM_STATE', state: this.state });
      this.emitState();
    } else {
      this.emitState();
      this.postLocal({ type: 'SET_READY', playerId: this.selfId, ready });
    }
  }

  public startMatch(): void {
    if (!this.state || !this.isHost) return;
    this.state.status = 'racing';
    this.state.started = true;
    this.state.startTime = this.getServerNow();
    if (this.usingRtdb) {
      update(ref(rtdb, `rooms/${this.state.code}`), {
        status: 'racing',
        startTime: serverTimestamp(),
      }).catch(() => {});
    } else {
      this.postLocal({ type: 'START_MATCH', state: this.state });
      if (!this.startedDispatched) {
        this.startedDispatched = true;
        this.onStartCb?.(this.state);
      }
    }
  }

  /**
   * Low-bandwidth ~10 Hz (every 100ms) telemetry push during active Room Match racing.
   */
  public pushTelemetry(data: {
    progress: number;
    laneX: number;
    speed: number;
    finished: boolean;
    finishTime: number;
  }): void {
    if (!this.state || this.state.status !== 'racing') return;
    const now = performance.now();
    if (!data.finished && now - this.lastTelemetryWrite < 100) return;
    this.lastTelemetryWrite = now;

    if (this.usingRtdb) {
      update(ref(rtdb, `rooms/${this.state.code}/players/${this.selfId}`), {
        progress: Math.round(data.progress * 10) / 10,
        laneX: Math.round(data.laneX * 100) / 100,
        speed: Math.round(data.speed * 10) / 10,
        finished: data.finished,
        finishTime: Math.round(data.finishTime * 100) / 100,
        lastUpdate: Date.now(),
      }).catch(() => {});
    } else {
      this.postLocal({
        type: 'TELEMETRY',
        playerId: this.selfId,
        progress: data.progress,
        laneX: data.laneX,
        speed: data.speed,
        finished: data.finished,
        finishTime: data.finishTime,
      });
    }
  }

  public leave(): void {
    if (this.state && this.selfId) {
      if (this.usingRtdb) {
        remove(ref(rtdb, `rooms/${this.state.code}/players/${this.selfId}`)).catch(() => {});
      } else {
        this.postLocal({ type: 'LEAVE', playerId: this.selfId });
      }
    }
    this.detachRtdbListener();
    this.closeBroadcast();
    this.state = null;
    this.isHost = false;
    this.usingRtdb = false;
    this.startedDispatched = false;
  }

  public destroy(): void {
    this.leave();
    if (this.offsetUnsub) {
      this.offsetUnsub();
      this.offsetUnsub = null;
    }
  }
}
