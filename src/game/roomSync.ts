/**
 * Clean local multi-tab Room Sync module using BroadcastChannel.
 * Designed so the transport internals can later be swapped to Firebase Realtime Database
 * without changing the Room Match UI or game launch code.
 */

export interface RoomPlayer {
  id: string;
  name: string;
  swatch: string;
  isHost: boolean;
  ready: boolean;
}

export interface RoomState {
  code: string;
  hostId: string;
  biome: string;
  weather: string;
  laps: number;
  autoFillBots: boolean;
  players: RoomPlayer[];
  started: boolean;
  updatedAt: number;
}

export type RoomMessage =
  | { type: 'ROOM_STATE'; state: RoomState }
  | { type: 'JOIN_REQUEST'; player: RoomPlayer }
  | { type: 'SET_READY'; playerId: string; ready: boolean }
  | { type: 'LEAVE'; playerId: string }
  | { type: 'START_MATCH'; state: RoomState }
  | { type: 'HOST_PING'; code: string };

export function generateRoomCode(): string {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `ASR-${num}`;
}

export function normalizeRoomCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!cleaned) return '';
  if (/^\d{4}$/.test(cleaned)) return `ASR-${cleaned}`;
  if (cleaned.startsWith('ASR') && !cleaned.startsWith('ASR-') && cleaned.length === 7) {
    return `ASR-${cleaned.slice(3)}`;
  }
  return cleaned.slice(0, 10);
}

export function buildInviteUrl(code: string): string {
  return `${window.location.origin}?room=${encodeURIComponent(code)}`;
}

export function makeLocalPlayerId(): string {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export class RoomSyncSession {
  private channel: BroadcastChannel | null = null;
  private state: RoomState | null = null;
  private selfId: string = '';
  private isHost: boolean = false;
  private onStateCb: ((state: RoomState) => void) | null = null;
  private onStartCb: ((state: RoomState) => void) | null = null;
  private onErrorCb: ((msg: string) => void) | null = null;
  private joinTimeout: number | null = null;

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

  private openChannel(code: string): void {
    this.closeChannel();
    if (typeof BroadcastChannel === 'undefined') return;
    this.channel = new BroadcastChannel(`asphalt_room_${code}`);
    this.channel.onmessage = (ev: MessageEvent<RoomMessage>) => {
      this.handleMessage(ev.data);
    };
  }

  private closeChannel(): void {
    if (this.joinTimeout !== null) {
      window.clearTimeout(this.joinTimeout);
      this.joinTimeout = null;
    }
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  private post(msg: RoomMessage): void {
    if (this.channel) {
      try {
        this.channel.postMessage(msg);
      } catch {
        // Channel closed or unavailable
      }
    }
  }

  private emitState(): void {
    if (this.state && this.onStateCb) {
      this.onStateCb(this.state);
    }
  }

  public createRoom(opts: {
    code: string;
    host: Omit<RoomPlayer, 'isHost' | 'ready'>;
    biome: string;
    weather: string;
    laps: number;
    autoFillBots: boolean;
  }): RoomState {
    this.selfId = opts.host.id;
    this.isHost = true;
    this.state = {
      code: opts.code,
      hostId: opts.host.id,
      biome: opts.biome,
      weather: opts.weather,
      laps: Math.max(1, Math.min(3, opts.laps)),
      autoFillBots: opts.autoFillBots,
      players: [
        {
          id: opts.host.id,
          name: opts.host.name,
          swatch: opts.host.swatch,
          isHost: true,
          ready: true,
        },
      ],
      started: false,
      updatedAt: Date.now(),
    };
    this.openChannel(opts.code);
    this.post({ type: 'ROOM_STATE', state: this.state });
    this.emitState();
    return this.state;
  }

  public joinRoom(
    rawCode: string,
    player: Omit<RoomPlayer, 'isHost' | 'ready'>
  ): boolean {
    const code = normalizeRoomCode(rawCode);
    if (!code) {
      this.onErrorCb?.('Please enter a valid Room Code (e.g. ASR-7429).');
      return false;
    }
    this.selfId = player.id;
    this.isHost = false;
    // Provisional local state until Host tab replies over BroadcastChannel
    this.state = {
      code,
      hostId: '',
      biome: 'nature',
      weather: 'sunset',
      laps: 2,
      autoFillBots: true,
      players: [
        {
          id: player.id,
          name: player.name,
          swatch: player.swatch,
          isHost: false,
          ready: false,
        },
      ],
      started: false,
      updatedAt: Date.now(),
    };
    this.openChannel(code);
    this.post({
      type: 'JOIN_REQUEST',
      player: {
        id: player.id,
        name: player.name,
        swatch: player.swatch,
        isHost: false,
        ready: false,
      },
    });
    this.emitState();

    // Gently notify if no host tab answered yet (still keeps Waiting Lobby open & listening!)
    this.joinTimeout = window.setTimeout(() => {
      if (this.state && !this.state.hostId && !this.isHost) {
        this.onErrorCb?.('Waiting for Host tab… Open the Host room in another tab on this PC to sync live.');
      }
    }, 900);
    return true;
  }

  public updateSettings(patch: Partial<Pick<RoomState, 'biome' | 'weather' | 'laps' | 'autoFillBots'>>): void {
    if (!this.state || !this.isHost) return;
    if (patch.biome !== undefined) this.state.biome = patch.biome;
    if (patch.weather !== undefined) this.state.weather = patch.weather;
    if (patch.laps !== undefined) this.state.laps = Math.max(1, Math.min(3, patch.laps));
    if (patch.autoFillBots !== undefined) this.state.autoFillBots = patch.autoFillBots;
    this.state.updatedAt = Date.now();
    this.post({ type: 'ROOM_STATE', state: this.state });
    this.emitState();
  }

  public setReady(ready: boolean): void {
    if (!this.state) return;
    if (this.isHost) {
      const me = this.state.players.find((p) => p.id === this.selfId);
      if (me) me.ready = ready;
      this.state.updatedAt = Date.now();
      this.post({ type: 'ROOM_STATE', state: this.state });
      this.emitState();
    } else {
      const me = this.state.players.find((p) => p.id === this.selfId);
      if (me) me.ready = ready;
      this.emitState();
      this.post({ type: 'SET_READY', playerId: this.selfId, ready });
    }
  }

  public startMatch(): void {
    if (!this.state || !this.isHost) return;
    this.state.started = true;
    this.state.updatedAt = Date.now();
    this.post({ type: 'START_MATCH', state: this.state });
    if (this.onStartCb) this.onStartCb(this.state);
  }

  public leave(): void {
    if (this.state && this.selfId) {
      this.post({ type: 'LEAVE', playerId: this.selfId });
    }
    this.closeChannel();
    this.state = null;
    this.isHost = false;
  }

  private handleMessage(msg: RoomMessage): void {
    if (!msg || !msg.type) return;

    if (this.isHost && this.state) {
      if (msg.type === 'JOIN_REQUEST') {
        const exists = this.state.players.some((p) => p.id === msg.player.id);
        if (!exists && this.state.players.length < 4) {
          this.state.players.push({
            id: msg.player.id,
            name: msg.player.name,
            swatch: msg.player.swatch,
            isHost: false,
            ready: false,
          });
          this.state.updatedAt = Date.now();
        }
        // Always reply with authoritative room state so the joining tab syncs immediately
        this.post({ type: 'ROOM_STATE', state: this.state });
        this.emitState();
      } else if (msg.type === 'SET_READY') {
        const p = this.state.players.find((x) => x.id === msg.playerId);
        if (p) {
          p.ready = msg.ready;
          this.state.updatedAt = Date.now();
          this.post({ type: 'ROOM_STATE', state: this.state });
          this.emitState();
        }
      } else if (msg.type === 'LEAVE') {
        this.state.players = this.state.players.filter((x) => x.id !== msg.playerId);
        this.state.updatedAt = Date.now();
        this.post({ type: 'ROOM_STATE', state: this.state });
        this.emitState();
      }
      return;
    }

    // Joined Guest tab handling
    if (msg.type === 'ROOM_STATE') {
      if (this.joinTimeout !== null) {
        window.clearTimeout(this.joinTimeout);
        this.joinTimeout = null;
      }
      this.state = msg.state;
      this.emitState();
    } else if (msg.type === 'START_MATCH') {
      if (this.joinTimeout !== null) {
        window.clearTimeout(this.joinTimeout);
        this.joinTimeout = null;
      }
      this.state = msg.state;
      this.emitState();
      if (this.onStartCb) this.onStartCb(msg.state);
    }
  }
}
