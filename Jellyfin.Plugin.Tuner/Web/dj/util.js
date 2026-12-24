// The few helpers player.js expects from Fretzpod's own util.js.
export class Emitter {
  constructor() { this.listeners = new Set(); }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(what) { for (const fn of this.listeners) fn(what); }
}
export const newId = (bytes = 8) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
export const log = (msg) => console.debug(`[DJ Mode] ${msg}`);
export const screenOffNote = () => '';
