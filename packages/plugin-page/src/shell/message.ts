import type { PageMessageSender } from "@keymaster/contracts";

export function createPageMessage() {
  let current: { title: string; body?: string } | undefined;
  const listeners = new Set<() => void>();
  function update(value: typeof current) {
    current = value;
    for (const notify of listeners) notify();
  }
  const sender: PageMessageSender = {
    show(title, body) { update({ title, body }); },
  };
  return {
    sender,
    snapshot: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    dismiss: () => update(undefined),
  };
}
