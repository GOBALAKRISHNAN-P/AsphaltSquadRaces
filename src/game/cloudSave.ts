import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { db } from '../firebase.ts';

export interface CloudPlayerProfile {
  uid: string;
  displayName: string;
  photoURL: string | null;
  gold: number;
  rp: number;
  level: number;
  selectedBike: string;
  unlockedBikes: string[];
  wins: number;
  totalRaces: number;
  bestNearMissScore: number;
  updatedAt?: unknown;
}

export interface LocalMergeInput {
  playerName: string;
  coins: number;
  rankPoints: number;
  level: number;
  equippedSkin: string;
  ownedSkins: string[];
  wins: number;
  totalRaces: number;
  bestNearMissScore: number;
}

/**
 * Loads players/{uid} from Firestore and safely merges with local state so
 * local progress (higher gold/RP/level/unlocked bikes) is never lost on first login.
 */
export async function loadAndMergeCloudProfile(
  uid: string,
  displayName: string,
  photoURL: string | null,
  local: LocalMergeInput
): Promise<CloudPlayerProfile | null> {
  try {
    const ref = doc(db, 'players', uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const fresh: CloudPlayerProfile = {
        uid,
        displayName: displayName || local.playerName,
        photoURL,
        gold: local.coins,
        rp: local.rankPoints,
        level: local.level,
        selectedBike: local.equippedSkin,
        unlockedBikes: Array.from(new Set(local.ownedSkins)),
        wins: local.wins,
        totalRaces: local.totalRaces,
        bestNearMissScore: local.bestNearMissScore,
        updatedAt: serverTimestamp(),
      };
      await setDoc(ref, fresh, { merge: true });
      return fresh;
    }

    const remote = snap.data() as Partial<CloudPlayerProfile>;
    const mergedBikes = Array.from(
      new Set([...(Array.isArray(remote.unlockedBikes) ? remote.unlockedBikes : []), ...local.ownedSkins])
    );
    const merged: CloudPlayerProfile = {
      uid,
      displayName: displayName || remote.displayName || local.playerName,
      photoURL: photoURL ?? remote.photoURL ?? null,
      gold: Math.max(Number(remote.gold) || 0, local.coins),
      rp: Math.max(Number(remote.rp) || 0, local.rankPoints),
      level: Math.max(Number(remote.level) || 1, local.level),
      selectedBike: local.equippedSkin || remote.selectedBike || 'kawasaki_green',
      unlockedBikes: mergedBikes,
      wins: Math.max(Number(remote.wins) || 0, local.wins),
      totalRaces: Math.max(Number(remote.totalRaces) || 0, local.totalRaces),
      bestNearMissScore: Math.max(Number(remote.bestNearMissScore) || 0, local.bestNearMissScore),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, merged, { merge: true });
    return merged;
  } catch (err) {
    console.warn('Firestore cloud load skipped (offline/fallback to local):', err);
    return null;
  }
}

/**
 * Auto-saves player progress to Firestore players/{uid}.
 * Call ONLY after race finish, purchases/unlocks, or rank updates (never in rAF).
 */
export async function saveCloudProfile(
  uid: string,
  displayName: string,
  photoURL: string | null,
  local: LocalMergeInput
): Promise<void> {
  try {
    const ref = doc(db, 'players', uid);
    await setDoc(
      ref,
      {
        uid,
        displayName,
        photoURL,
        gold: local.coins,
        rp: local.rankPoints,
        level: local.level,
        selectedBike: local.equippedSkin,
        unlockedBikes: Array.from(new Set(local.ownedSkins)),
        wins: local.wins,
        totalRaces: local.totalRaces,
        bestNearMissScore: local.bestNearMissScore,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('Firestore cloud save skipped (offline):', err);
  }
}

/**
 * Fetches Top 10 Leaderboard entries ordered by RP descending.
 */
export async function fetchTopLeaderboard(maxCount = 10): Promise<CloudPlayerProfile[]> {
  try {
    const q = query(collection(db, 'players'), orderBy('rp', 'desc'), limit(maxCount));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data() as Partial<CloudPlayerProfile>;
      return {
        uid: d.id,
        displayName: String(data.displayName || 'RACER'),
        photoURL: data.photoURL ?? null,
        gold: Number(data.gold) || 0,
        rp: Number(data.rp) || 0,
        level: Number(data.level) || 1,
        selectedBike: String(data.selectedBike || 'kawasaki_green'),
        unlockedBikes: Array.isArray(data.unlockedBikes) ? data.unlockedBikes : [],
        wins: Number(data.wins) || 0,
        totalRaces: Number(data.totalRaces) || 0,
        bestNearMissScore: Number(data.bestNearMissScore) || 0,
      };
    });
  } catch (err) {
    console.warn('Leaderboard fetch failed (offline):', err);
    return [];
  }
}
