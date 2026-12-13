import type { Scene } from '../../scene';
import type { Layer, Quality, ViewMode } from '../../types';
import type { CameraRig } from '../env/camera';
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
  /** Settled orthographic zoom factor of the strategy camera (not frame height in metres). */
  rtsZoom?: number;
  /** Close orbit around the focus; azimuth is atan2(offset.z, offset.x), as CameraRig.setOrbit takes it. */
  orbit?: { distance: number; elevation: number; azimuth: number };
}

export type FramingRig = Pick<CameraRig, 'setZoomNow' | 'setOrbit'>;

type Controls = Pick<Scene, 'setLayer' | 'setSmoothMode' | 'setQuality' | 'setFrameCap' |
  'setInsets' | 'setView' | 'focusChimp' | 'panTo'>;

export function restoreControls(scene: Controls, debug: { autoQuality: boolean }, state: RecoveryState, rig?: FramingRig) {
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
  // Framing goes last: setView, focusChimp and panTo all reset zoom or orbit to their defaults.
  const { rtsZoom, orbit } = state;
  if (state.mode === 'rts' && rtsZoom !== undefined && Number.isFinite(rtsZoom) && rtsZoom > 0) rig?.setZoomNow(rtsZoom);
  if (state.mode === 'close' && orbit && Number.isFinite(orbit.distance) && orbit.distance > 0 &&
    Number.isFinite(orbit.elevation) && Number.isFinite(orbit.azimuth)) {
    rig?.setOrbit(orbit.distance, orbit.elevation, orbit.azimuth, true);
  }
}

// A focus can move past the last legal window centre. Compare the clamped
// destination before invalidating either the habitat or temporal history.
export function nextWindowOrigin(origin: readonly [number, number], x: number, z: number,
  halfSize: number, next: [number, number]): boolean {
  if (!needsRecentre(...origin, x, z)) return false;
  windowCentre(x, z, 0, 0, next, 0, halfSize);
  return next[0] !== origin[0] || next[1] !== origin[1];
}
