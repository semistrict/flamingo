import { useSyncExternalStore, type ReactNode } from "react";

/** A piece of the page that stands at a place in the scene. */
export interface Label {
  readonly id: string;
  readonly content: ReactNode;
  /** Gets its element, or null once that is gone. */
  readonly place: (element: HTMLElement | null) => void;
}

/** The labels of one scene. The things in it say what they are, and `LabelLayer` shows them. */
export class Labels {
  #shown: readonly Label[] = [];
  readonly #listeners = new Set<() => void>();

  readonly all = () => this.#shown;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  show(label: Label): void {
    const known = this.#shown.some(({ id }) => id === label.id);
    this.#change(known ? this.#shown.map((other) => (other.id === label.id ? label : other)) : [...this.#shown, label]);
  }

  remove(id: string): void {
    this.#change(this.#shown.filter((label) => label.id !== id));
  }

  #change(shown: readonly Label[]): void {
    this.#shown = shown;
    for (const listener of this.#listeners) listener();
  }
}

/** Over the scene, but part of the page: what is in a label has the page's contexts, such as its site. */
export function LabelLayer({ labels }: { labels: Labels }) {
  const shown = useSyncExternalStore(labels.subscribe, labels.all);
  return (
    <div className="fl-scene-labels">
      {shown.map(({ id, content, place }) => (
        <div key={id} ref={place} className="fl-scene-label">
          {content}
        </div>
      ))}
    </div>
  );
}
