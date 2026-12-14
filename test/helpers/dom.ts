// A minimal DOM stand-in for the few UI behaviours that need focus and keys (no jsdom: the repo has two dependencies).
// Built on vnodes.ts: a component is rendered to a vnode tree, and a key goes to the vnode's own handler.
import { walk } from "./vnodes.ts";

type VNode = { type: unknown; props: Record<string, any> };
export type FakeEl = { name: string; focus(): void; focused: number };

/** A `document` with an `activeElement` that `focus()` moves; `restore()` puts the old one back. */
export function fakeDocument() {
  const had = Object.getOwnPropertyDescriptor(globalThis, "document");
  const doc: { activeElement: FakeEl | null } = { activeElement: null };
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  return {
    doc,
    el(name: string): FakeEl {
      const e: FakeEl = { name, focused: 0, focus() { e.focused++; doc.activeElement = e; } };
      return e;
    },
    restore() {
      if (had) Object.defineProperty(globalThis, "document", had);
      else delete (globalThis as { document?: unknown }).document;
    },
  };
}

/** The vnodes a component renders to (components expanded). */
export const render = (vnode: unknown): VNode[] => walk(vnode) as VNode[];

/** Presses a key on a vnode: its `onKeyDown` gets an event; what it prevented or stopped is reported. */
export function key(node: VNode, name: string, init: { shiftKey?: boolean } = {}) {
  const out = { prevented: false, stopped: false };
  node.props.onKeyDown({ key: name, shiftKey: false, isComposing: false, keyCode: 0, ...init, preventDefault: () => (out.prevented = true), stopPropagation: () => (out.stopped = true) });
  return out;
}
