// The least of a browser the creature layer touches when it is built under Node: an element that accepts styles,
// classes and children, a document that hands them out, a ResizeObserver that never fires and a window that is the
// global object. Nothing is laid out and nothing is drawn. Installed once per process; tests that need it import
// creature-stage.ts, which calls installDom() before the layer is created.

class StubStyle {
  [key: string]: unknown;
  setProperty(name: string, value: string): void { this[name] = value; }
  removeProperty(name: string): void { delete this[name]; }
}

class StubClassList {
  private readonly names = new Set<string>();
  add(...n: string[]): void { for (const x of n) this.names.add(x); }
  remove(...n: string[]): void { for (const x of n) this.names.delete(x); }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name); else this.names.delete(name);
    return on;
  }
  contains(name: string): boolean { return this.names.has(name); }
}

export class StubElement {
  readonly style = new StubStyle();
  readonly classList = new StubClassList();
  readonly dataset: Record<string, string> = {};
  readonly children: StubElement[] = [];
  parentNode: StubElement | null = null;
  id = ''; className = ''; textContent = ''; hidden = false;
  clientWidth = 1440; clientHeight = 900; offsetWidth = 0; offsetHeight = 0;
  constructor(readonly tagName: string) {}
  appendChild(child: StubElement): StubElement { child.parentNode = this; this.children.push(child); return child; }
  append(...nodes: StubElement[]): void { for (const n of nodes) this.appendChild(n); }
  removeChild(child: StubElement): StubElement { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; return child; }
  remove(): void { this.parentNode?.removeChild(this); }
  insertAdjacentHTML(): void {}
  setAttribute(): void {}
  getAttribute(): null { return null; }
  addEventListener(): void {}
  removeEventListener(): void {}
  getBoundingClientRect() { return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight, x: 0, y: 0 }; }
  querySelectorAll(): StubElement[] { return []; }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let installed = false;

/** Defines window, document, ResizeObserver and getComputedStyle on the global object when they are missing. */
export function installDom(): void {
  if (installed) return;
  installed = true;
  const g = globalThis as Record<string, unknown>;
  const byId = new Map<string, StubElement>();
  const head = new StubElement('head'), body = new StubElement('body');
  const appendHead = head.appendChild.bind(head);
  head.appendChild = (child: StubElement) => { if (child.id) byId.set(child.id, child); return appendHead(child); };
  g.document ??= {
    head, body,
    createElement: (tag: string) => new StubElement(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  };
  g.ResizeObserver ??= StubResizeObserver;
  g.getComputedStyle ??= () => ({ position: 'relative' });
  g.devicePixelRatio ??= 2;
  g.addEventListener ??= () => {};
  g.removeEventListener ??= () => {};
  g.window ??= globalThis;
}

/** A container the layer can hang its label overlay on. */
export function stubContainer(width = 1440, height = 900): HTMLElement {
  const el = new StubElement('div');
  el.clientWidth = width; el.clientHeight = height;
  return el as unknown as HTMLElement;
}
