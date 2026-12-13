import type { Scene } from '../../scene';
import type { Layer, Quality, ViewMode } from '../../types';
import { needsRecentre, windowCentre } from '../env/field';

export interface RecoveryState {
  followId: number | null;
  selectedId: number | null;
  mode: ViewMode;
  x: number;
  z: number;
  layers: Record<Layer, boolean>;
  smooth: boolean;
  quality: Quality;
  frameCap: boolean;
  autoQuality: boolean;
  insets: Parameters<NonNullable<Scene['setInsets']>>[0];
}

type Controls = Pick<Scene, 'setLayer' | 'setSmoothMode' | 'setQuality' | 'setFrameCap' |
  'setInsets' | 'setView' | 'focusChimp' | 'panTo'>;

export function restoreControls(scene: Controls, debug: { autoQuality: boolean }, state: RecoveryState) {
  for (const layer of Object.keys(state.layers) as Layer[]) scene.setLayer(layer, state.layers[layer]);
  scene.setSmoothMode?.(state.smooth);
  scene.setQuality(state.quality);
  scene.setFrameCap?.(state.frameCap);
  debug.autoQuality = state.autoQuality;
  scene.setInsets?.(state.insets);
  scene.setView(state.mode);
  if (state.mode === 'cinematic') return;
  if (state.followId !== null) scene.focusChimp(state.followId);
  else scene.panTo(state.x, state.z);
}

// A focus can move past the last legal window centre. Compare the clamped
// destination before invalidating either the habitat or temporal history.
export function nextWindowOrigin(origin: readonly [number, number], x: number, z: number,
  halfSize: number, next: [number, number]): boolean {
  if (!needsRecentre(...origin, x, z)) return false;
  windowCentre(x, z, 0, 0, next, 0, halfSize);
  return next[0] !== origin[0] || next[1] !== origin[1];
}
