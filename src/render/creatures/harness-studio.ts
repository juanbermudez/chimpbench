import type { Action } from '../../types';
import './harness-studio.css';

const shots = {
  face: { label: 'Face', action: 'rest', detail: true },
  rest: { label: 'Rest', action: 'rest', detail: false },
  walk: { label: 'Walk', action: 'travel', detail: false },
  forage: { label: 'Forage', action: 'forage', detail: false },
  groom: { label: 'Partner groom', action: 'groom', detail: false },
  fight: { label: 'Fight', action: 'attack', detail: false },
  call: { label: 'Pant-hoot', action: 'call', detail: false },
  display: { label: 'Display', action: 'display', detail: false },
  climb: { label: 'Climb', action: 'climb', detail: false },
  hug: { label: 'Hug', action: 'reconcile', detail: false },
  play: { label: 'Play', action: 'play', detail: false },
  nest: { label: 'Nest', action: 'nest', detail: false },
} as const satisfies Record<string, { label: string; action: Action; detail: boolean }>;

/** Parts the camera can close in on, by the bones they lie between. `?tilt=` raises it (degrees), so the palm and the sole can be seen. */
const parts = { 'left hand': ['handL', 'fingL2'], 'right hand': ['handR', 'fingR2'], 'left foot': ['footL', 'toeL'], 'right foot': ['footR', 'toeR'] } as const;

export function characterStudio(query: URLSearchParams) {
  document.title = 'ChimpBench Character Studio';
  const requested = query.get('shot') ?? 'face';
  const shot = Object.hasOwn(shots, requested) ? requested as keyof typeof shots : 'face';
  const preset = shots[shot];
  const panel = document.createElement('aside');
  panel.className = 'character-studio';
  panel.innerHTML = `
    <header><h1>Character Studio</h1><p role="status">Loading the adult chimp…</p></header>
    <label>Pose<select></select></label>
    <label>View<select data-view><option value="front">Front</option><option value="side">Side</option><option value="quarter">Three-quarter</option><option value="back">Back</option></select></label>
    <label>Close-up<select data-part><option value="">None</option></select></label>
    <label>Lighting<select data-light><option value="neutral">Neutral</option><option value="rim">Rim light</option></select></label>
    <label>Coat<select data-coat><option value="dry">Dry</option><option value="wet">Wet</option></select></label>
    <label data-face>Eye closure<input type="range" min="0" max="1" value="0" step="0.01"></label>
    <label class="toggle"><input data-groom type="checkbox" checked> Silhouette groom</label>
    <label class="toggle"><input data-rig type="checkbox"> Rig overlay</label>
    <div class="studio-transport"><button type="button" data-play>Play</button><button type="button" data-step>Step 1 frame</button></div>
    <output>Frame 0</output>`;
  document.body.appendChild(panel);
  document.body.classList.add('studio-open');
  panel.querySelector<HTMLElement>('[data-face]')!.hidden = !preset.detail;

  const poses = panel.querySelector<HTMLSelectElement>('select')!;
  for (const [id, value] of Object.entries(shots)) poses.add(new Option(value.label, id));
  poses.value = shot;
  poses.addEventListener('change', () => {
    const url = new URL(location.href);
    url.searchParams.set('shot', poses.value);
    location.href = url.href;
  });

  const views = panel.querySelector<HTMLSelectElement>('[data-view]')!;
  const angle = { front: 0, side: Math.PI / 2, quarter: Math.PI / 4, back: Math.PI } as const;
  const view = query.get('view');
  views.value = view && Object.hasOwn(angle, view) ? view : 'quarter';
  const part = panel.querySelector<HTMLSelectElement>('[data-part]')!;
  for (const name of Object.keys(parts)) part.add(new Option(name, name));
  part.value = Object.hasOwn(parts, query.get('part') ?? '') ? query.get('part')! : '';
  const tilt = Number(query.get('tilt') ?? '20') * Math.PI / 180;
  const lighting = panel.querySelector<HTMLSelectElement>('[data-light]')!;
  const coat = panel.querySelector<HTMLSelectElement>('[data-coat]')!;
  coat.value = query.get('coat') === 'wet' ? 'wet' : 'dry';
  const blink = panel.querySelector<HTMLInputElement>('input[type=range]')!;
  const groom = panel.querySelector<HTMLInputElement>('[data-groom]')!;
  const rig = panel.querySelector<HTMLInputElement>('[data-rig]')!;
  const play = panel.querySelector<HTMLButtonElement>('[data-play]')!;
  const step = panel.querySelector<HTMLButtonElement>('[data-step]')!;
  const status = panel.querySelector<HTMLParagraphElement>('[role=status]')!;
  const position = panel.querySelector<HTMLOutputElement>('output')!;
  const requestedFrame = Number(query.get('frame') ?? '0');
  const captureFrame = Number.isInteger(requestedFrame) && requestedFrame >= 0 && requestedFrame <= 1800 ? requestedFrame : 0;
  let playing = false, stepping = false, frame = 0;
  play.addEventListener('click', () => {
    playing = !playing;
    play.textContent = playing ? 'Pause' : 'Play';
    step.disabled = playing;
  });
  step.addEventListener('click', () => { stepping = true; });
  return {
    ...preset,
    get angle() { return angle[views.value as keyof typeof angle]; },
    get part() { return parts[part.value as keyof typeof parts] ?? null; },
    tilt: Number.isFinite(tilt) ? tilt : 0,
    get blink() { return blink.valueAsNumber; },
    get groom() { return groom.checked; },
    get rig() { return rig.checked; },
    get wetCoat() { return coat.value === 'wet'; },
    get rimLight() { return lighting.value === 'rim'; },
    advance() {
      if (!playing && !stepping && frame >= captureFrame) return 0;
      stepping = false;
      position.value = `Frame ${++frame}`;
      return 1 / 60;
    },
    status(message: string) { if (status.textContent !== message) status.textContent = message; },
  };
}
