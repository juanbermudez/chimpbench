import type { Ctx } from './app';
import { DEFAULT_D1_BASE_URL, validateEndpoint } from '../providers/config';
import { icon } from './icons';
import { esc } from './format';

// Onboarding banner (when Local D1 is not detected on first load) and Download &
// Local Setup modal for connecting `LiquidAI/d1-Omni-2B + LadybugDB v11`.

const INSTALL_CMD = `python3 -m venv training/v2/.venv && source training/v2/.venv/bin/activate
pip install "torch>=2.5" "transformers==5.19.0" "ladybug>=0.23.0" safetensors accelerate huggingface_hub einops sentencepiece pillow torchvision`;

const LAUNCH_CMD = `python3 training/v2/serve_d1.py \\
  --model LiquidAI/d1-Omni-2B \\
  --adapter artifacts/v11/campaign-2b/champion_adapter \\
  --port 8765`;

async function copyText(text: string, button: HTMLButtonElement) {
  const prev = button.innerHTML;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); button.textContent = 'Copied'; } catch { button.textContent = 'Select & copy'; }
    ta.remove();
  }
  setTimeout(() => { button.innerHTML = prev; }, 1600);
}

/**
 * Non-blocking startup onboarding banner shown when Local D1 is not detected at startup.
 * Lets visitors immediately launch the recorded v11-hc3 D1 replay or open the guided setup modal.
 */
export function createD1Onboarding(root: HTMLElement, ctx: Ctx) {
  let visible = false;
  let busy = false;
  let endpoint = DEFAULT_D1_BASE_URL;

  root.innerHTML = `<div class="d1-onboard-card glass" role="region" aria-label="Choose D1 mode">
    <div class="d1-ob-head">
      <div>
        <span class="eyebrow">d1-Omni-2B · LadybugDB v11</span>
        <h3>Local D1 model not detected</h3>
      </div>
      <button type="button" class="icon-btn sm" data-ob="dismiss" aria-label="Dismiss startup choice">${icon('close')}</button>
    </div>
    <p class="d1-ob-copy">No local D1 server responded at <code class="mono" data-k="ob-url"></code>. Watch a recorded run of our trained <b>v11-hc3</b> champion immediately, or download &amp; run D1 locally for live open-ended simulation.</p>
    <div class="d1-ob-actions">
      <button type="button" class="btn btn-gold" data-ob="replay">${icon('play')}<span>Watch Recorded D1 Replay</span></button>
      <button type="button" class="btn" data-ob="setup">${icon('download')}<span>Download &amp; Run Live D1 Locally</span></button>
    </div>
    <p class="d1-ob-meta mono">Saved Replay: Seed 211 · 49/49 chimps · LadybugDB context memory · 0 fallbacks</p>
  </div>`;

  const urlEl = root.querySelector<HTMLElement>('[data-k="ob-url"]')!;
  const replayBtn = root.querySelector<HTMLButtonElement>('[data-ob="replay"]')!;
  const setupBtn = root.querySelector<HTMLButtonElement>('[data-ob="setup"]')!;

  function sync() {
    root.hidden = !visible;
    urlEl.textContent = endpoint;
    replayBtn.disabled = busy;
    setupBtn.disabled = busy;
  }

  root.addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-ob]');
    if (!btn) return;
    const act = btn.dataset.ob;
    if (act === 'dismiss') {
      visible = false;
      sync();
      ctx.refresh();
    } else if (act === 'replay') {
      if (busy) return;
      busy = true;
      replayBtn.querySelector('span')!.textContent = 'Loading D1 Replay…';
      sync();
      void (ctx.deps.startReplay ? ctx.deps.startReplay() : Promise.resolve(ctx.deps.setProvider?.('replay')))
        .then(() => { visible = false; })
        .catch(err => {
          ctx.notify({
            text: `Could not load Saved D1 Replay: ${err instanceof Error ? err.message : String(err)}`,
            cat: 'model', title: 'Replay unavailable', severity: 2,
          });
        })
        .finally(() => {
          busy = false;
          replayBtn.querySelector('span')!.textContent = 'Watch Recorded D1 Replay';
          sync();
          ctx.refresh();
        });
    } else if (act === 'setup') {
      ctx.openD1Setup();
    }
  });

  sync();
  return {
    show(url: string) {
      endpoint = url || DEFAULT_D1_BASE_URL;
      visible = true;
      sync();
    },
    hide() {
      if (!visible) return;
      visible = false;
      sync();
    },
    get visible() { return visible; },
  };
}

/**
 * Guided Download & Local D1 Setup modal dialog.
 * Explains D1 + LadybugDB v11, lists hardware/download size, gives copyable commands,
 * lets users configure the local server URL, and tests/switches live to Local D1.
 */
export function createD1SetupDialog(dialog: HTMLDialogElement, ctx: Ctx) {
  dialog.innerHTML = `<form method="dialog" class="dlg d1-dlg" tabindex="-1">
    <header class="dock-head">
      <div>
        <span class="eyebrow">Local Decision Model</span>
        <h2>Download &amp; Run Live D1 Locally</h2>
      </div>
      <button class="icon-btn" value="close" aria-label="Close Local D1 setup">${icon('close')}</button>
    </header>

    <p class="d1-lead">Every living chimpanzee in ChimpBench decides in lockstep through <b>LiquidAI/d1-Omni-2B</b> fine-tuned with our <b>v11-hc3</b> LoRA adapter, paired with a per-chimp <b>LadybugDB</b> entity-relational memory graph and bio-plasticity layer. Running it locally enables live open-ended worlds, custom seeds, and interactive field experiments.</p>

    <div class="d1-specs" role="list" aria-label="Model and hardware requirements">
      <div class="d1-spec" role="listitem">
        <span class="eyebrow">Download Size</span>
        <b>~4.2 GB + 62 MB</b>
        <span>d1-Omni-2B base weights &amp; v11 LoRA adapter</span>
      </div>
      <div class="d1-spec" role="listitem">
        <span class="eyebrow">Hardware</span>
        <b>MPS / 6–8 GB VRAM</b>
        <span>Apple Silicon (M1–M4) or NVIDIA CUDA GPU</span>
      </div>
      <div class="d1-spec" role="listitem">
        <span class="eyebrow">CPU Fallback</span>
        <b>Supported</b>
        <span>Works on CPU (<code>--device cpu</code>), slower passes</span>
      </div>
    </div>

    <section class="d1-step" aria-labelledby="d1-step1-h">
      <div class="d1-step-head">
        <h3 class="eyebrow" id="d1-step1-h">1. Install Python dependencies</h3>
        <button type="button" class="link-btn" data-copy="install">${icon('copy')}Copy</button>
      </div>
      <pre class="d1-code mono"><code>${esc(INSTALL_CMD)}</code></pre>
    </section>

    <section class="d1-step" aria-labelledby="d1-step2-h">
      <div class="d1-step-head">
        <h3 class="eyebrow" id="d1-step2-h">2. Download model &amp; launch local D1 server</h3>
        <button type="button" class="link-btn" data-copy="launch">${icon('copy')}Copy</button>
      </div>
      <pre class="d1-code mono"><code>${esc(LAUNCH_CMD)}</code></pre>
      <p class="subtle">First launch automatically downloads <code>LiquidAI/d1-Omni-2B</code> (~4.2 GB) from HuggingFace Hub to your local cache and serves CORS-enabled lockstep endpoints (<code>/status</code>, <code>/reset</code>, <code>/decide</code>, <code>/decide_batch</code>).</p>
    </section>

    <section class="d1-connect" aria-labelledby="d1-conn-h">
      <h3 class="eyebrow" id="d1-conn-h">3. Connect ChimpBench to your local server</h3>
      <div class="d1-url-row">
        <input type="url" class="mono" data-k="d1-url" aria-label="Local D1 server URL" placeholder="${DEFAULT_D1_BASE_URL}" spellcheck="false" autocomplete="off">
        <button type="button" class="btn btn-gold" data-act="connect-d1">${icon('power')}<span>Check Connection &amp; Switch to Live D1</span></button>
      </div>
      <div class="d1-conn-status" data-k="conn-status" role="status" aria-live="polite"></div>
    </section>

    <footer class="d1-foot">
      <span class="subtle">Want to explore immediately without downloading weights?</span>
      <button type="button" class="btn" data-act="switch-replay">${icon('play')}Watch Recorded D1 Replay</button>
    </footer>
  </form>`;

  const urlInput = dialog.querySelector<HTMLInputElement>('[data-k="d1-url"]')!;
  const statusEl = dialog.querySelector<HTMLElement>('[data-k="conn-status"]')!;
  const connectBtn = dialog.querySelector<HTMLButtonElement>('[data-act="connect-d1"]')!;
  const replayBtn = dialog.querySelector<HTMLButtonElement>('[data-act="switch-replay"]')!;
  let checking = false;

  function setStatus(tone: 'idle' | 'busy' | 'ok' | 'warn', html: string) {
    statusEl.dataset.tone = tone;
    statusEl.innerHTML = html;
  }

  function syncFromDecider() {
    const d = ctx.deps.decider;
    const currentUrl = ctx.deps.d1BaseUrl?.() || d.baseUrl || DEFAULT_D1_BASE_URL;
    if (!urlInput.value) urlInput.value = currentUrl;
    if (d.provider === 'd1' && d.ready && d.identity) {
      setStatus('ok', `<span class="led" data-tone="ok"></span><span>Connected to Live D1 · <b>${esc(d.identity.model)}</b> (${esc(d.identity.adapter)} · ${esc(d.identity.device)})</span>`);
    } else if (d.provider === 'replay') {
      setStatus('idle', `<span class="led" data-tone="off"></span><span>Currently watching <b>Saved D1 Replay</b>. Start <code>serve_d1.py</code> above, then click Check Connection.</span>`);
    } else if (d.phase === 'loading') {
      setStatus('busy', `<span class="led" data-tone="loading"></span><span>Local D1 server is loading weights…</span>`);
    } else {
      setStatus('warn', `<span class="led" data-tone="warn"></span><span>${esc(d.lastError || `No Local D1 server reachable at ${currentUrl}.`)}</span>`);
    }
  }

  async function tryConnect() {
    if (checking) return;
    let cleaned = '';
    try {
      cleaned = validateEndpoint(urlInput.value || DEFAULT_D1_BASE_URL, true);
    } catch (err) {
      setStatus('warn', `<span class="led" data-tone="warn"></span><span>${esc(err instanceof Error ? err.message : String(err))}</span>`);
      return;
    }
    urlInput.value = cleaned;
    checking = true;
    connectBtn.disabled = true;
    setStatus('busy', `<span class="led" data-tone="loading"></span><span>Probing <code class="mono">${esc(cleaned)}/status</code>…</span>`);

    try {
      const st = ctx.deps.switchToLiveD1
        ? await ctx.deps.switchToLiveD1(cleaned)
        : (ctx.deps.checkLocalD1 ? await ctx.deps.checkLocalD1(cleaned) : { ready: false, phase: 'unavailable', error: 'Local D1 probe unavailable' });
      if (st.ready && st.identity) {
        setStatus('ok', `<span class="led" data-tone="ok"></span><span>Connected! <b>${esc(st.identity.model)}</b> · ${esc(st.identity.adapter)} · ${esc(st.identity.device)} · LadybugDB ${esc(st.identity.memoryMode)}</span>`);
        ctx.refresh();
        setTimeout(() => { if (dialog.open) dialog.close(); }, 650);
      } else if (st.phase === 'loading') {
        setStatus('busy', `<span class="led" data-tone="loading"></span><span>Server reachable at <code>${esc(cleaned)}</code>, still loading <b>d1-Omni-2B</b> weights. Check again in a few seconds.</span>`);
      } else {
        setStatus('warn', `<span class="led" data-tone="warn"></span><span>Could not connect to <code>${esc(cleaned)}</code>: ${esc(st.error || `server returned phase "${st.phase}"`)}. Make sure <code>serve_d1.py</code> is running.</span>`);
      }
    } catch (err) {
      setStatus('warn', `<span class="led" data-tone="warn"></span><span>Connection failed (${esc(err instanceof Error ? err.message : String(err))}). Start <code>serve_d1.py</code> locally and try again.</span>`);
    } finally {
      checking = false;
      connectBtn.disabled = false;
      ctx.refresh();
    }
  }

  dialog.addEventListener('click', e => {
    const el = e.target as HTMLElement;
    const cp = el.closest<HTMLButtonElement>('[data-copy]');
    if (cp) {
      void copyText(cp.dataset.copy === 'install' ? INSTALL_CMD : LAUNCH_CMD, cp);
      return;
    }
    if (el.closest('[data-act="connect-d1"]')) {
      void tryConnect();
      return;
    }
    if (el.closest('[data-act="switch-replay"]')) {
      replayBtn.disabled = true;
      void (ctx.deps.startReplay ? ctx.deps.startReplay() : Promise.resolve(ctx.deps.setProvider?.('replay')))
        .finally(() => {
          replayBtn.disabled = false;
          if (dialog.open) dialog.close();
          ctx.refresh();
        });
    }
  });

  urlInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void tryConnect();
    }
  });

  return {
    open() {
      urlInput.value = ctx.deps.d1BaseUrl?.() || ctx.deps.decider.baseUrl || DEFAULT_D1_BASE_URL;
      syncFromDecider();
      if (!dialog.open) dialog.showModal();
    },
    close() {
      if (dialog.open) dialog.close();
    },
    get openState() { return dialog.open; },
  };
}
