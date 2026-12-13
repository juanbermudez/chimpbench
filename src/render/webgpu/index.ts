import type { createScene, Scene } from '../../scene';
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
    let first: GPUAdapter | undefined = support.adapter;
    return (...args) => {
      const adapter = first;
      first = undefined;
      let active: Scene, disposed = false, failed = false;
      function recover(error: unknown) {
        if (disposed || failed) return;
        failed = true;
        warn(error);
        const view = active?.getZoom?.().view, quality = active?.getQuality?.();
        active?.dispose();
        active = fallback(...args);
        if (quality) active.setQuality(quality);
        if (view) active.setView(view);
      }
      try { active = createSceneWebGPU(args, adapter, recover); }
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
