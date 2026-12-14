import type { createScene, Scene } from '../../scene';
import { restoreControls, type FramingRig, type RecoveryState } from './scene-state';
import { probeWebGPUSupport, wantsWebGPU } from './capability';

export { probeWebGPUSupport, wantsWebGPU };
type Factory = typeof createScene;

// Keep Three's node library behind this boundary. startScene is synchronous, including
// when a viewer opens a second world. Each canvas gets a fresh adapter and device.
export async function createWebGPUSceneAdapter(search: string, fallback: Factory): Promise<Factory> {
  if (!wantsWebGPU(search)) return fallback;
  const warn = (reason: unknown) => console.warn('Using WebGL2:', String(reason));
  try {
    const support = await probeWebGPUSupport();
    if (!support.supported) { warn(support.reason); return fallback; }
    const { createSceneWebGPU } = await import('./scene-webgpu');
    // The real environment passes draw the frame. ?env=stub keeps the stand-in, to tell the two apart.
    const envKind = new URLSearchParams(search).get('env') === 'stub' ? 'stub' : 'real';
    let first: GPUAdapter | undefined = support.adapter;
    return (...args) => {
      const adapter = first;
      first = undefined;
      let active: Scene, disposed = false, failed = false;
      function recover(error: unknown, state: RecoveryState) {
        if (disposed || failed) return;
        failed = true;
        warn(error);
        active.dispose();
        const [container, world, onSelect] = args;
        // Seed the field around the live subject. Restore the view only after
        // applying its controls, without replaying the original startup view.
        active = fallback(container, world, onSelect, { focusId: state.followId ?? state.selectedId ?? undefined });
        const canvas = container.querySelector<HTMLCanvasElement & {
          __env: { debug: { autoQuality: boolean }; rig: FramingRig };
        }>('canvas')!;
        restoreControls(active, canvas.__env.debug, state, canvas.__env.rig);
      }
      try { active = createSceneWebGPU(args, adapter, recover, envKind); }
      catch (error) { warn(error); return fallback(...args); }
      // Late device loss must also redirect previously captured method references.
      return new Proxy(active, {
        get(_, key: keyof Scene) {
          if (key === 'dispose') return () => { disposed = true; active.dispose(); };
          if (typeof active[key] !== 'function') return active[key];
          return (...values: unknown[]) => Reflect.apply(active[key] as Function, active, values);
        },
      });
    };
  } catch (error) {
    warn(error);
    return fallback;
  }
}
