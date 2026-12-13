import type { WeatherBounds } from "./WeatherTypes.js";

interface PageDescriptor {
  readonly bounds: Readonly<WeatherBounds>;
}

interface Page<Descriptor, Tile> {
  readonly owner: object;
  readonly descriptor: Descriptor;
  readonly controller: AbortController;
  consumers: number;
  loading: boolean;
  tile: Tile | null;
}

/** Shares a dated regional transfer until the last interested view moves away. */
export class WeatherRegionalPageCache<Descriptor extends PageDescriptor, Tile> {
  private readonly views = new Map<object, Page<Descriptor, Tile>>();
  private readonly pages = new Set<Page<Descriptor, Tile>>();

  clear(): void {
    const pages = Array.from(this.pages);
    this.views.clear();
    this.pages.clear();
    for (const page of pages) {
      page.controller.abort();
    }
  }

  release(consumer: object): void {
    const page = this.views.get(consumer);
    if (page) {
      this.views.delete(consumer);
      this.detach(page);
    }
  }

  private detach(page: Page<Descriptor, Tile>): void {
    if (--page.consumers === 0) {
      this.pages.delete(page);
      page.controller.abort();
    }
  }

  protected selectPage(
    consumer: object,
    owner: object,
    selected: Descriptor,
    same: (left: Descriptor, right: Descriptor) => boolean,
    load: (descriptor: Descriptor, signal: AbortSignal) => Promise<Tile | null>,
    changed: () => void,
    retryFailedForNewConsumer = false,
  ): Tile | null {
    const previous = this.views.get(consumer);
    if (previous?.owner === owner && same(previous.descriptor, selected)) {
      return previous.tile;
    }
    let next: Page<Descriptor, Tile> | undefined;
    for (const page of this.pages) {
      if (page.owner === owner && same(page.descriptor, selected)) {
        next = page;
        break;
      }
    }
    if (!next) {
      const descriptor = Object.freeze({
        ...selected,
        bounds: Object.freeze({ ...selected.bounds }),
      });
      const page: Page<Descriptor, Tile> = {
        owner,
        descriptor,
        controller: new AbortController(),
        consumers: 0,
        loading: false,
        tile: null,
      };
      this.pages.add(page);
      next = page;
    }
    // A held demand returned above. Only a new subscriber can start an opted-in retry.
    if (
      !next.loading &&
      !next.tile &&
      (next.consumers === 0 || retryFailedForNewConsumer)
    ) {
      const page = next;
      page.loading = true;
      const signal = page.controller.signal;
      void Promise.resolve().then(async () => {
        if (signal.aborted) {
          return;
        }
        let tile: Tile | null;
        try {
          tile = await load(page.descriptor, signal);
        } catch {
          // A failed optional transfer keeps the global parent visible.
          return;
        } finally {
          page.loading = false;
        }
        if (tile && !signal.aborted) {
          page.tile = tile;
          changed();
        }
      });
    }
    this.views.set(consumer, next);
    next.consumers++;
    if (previous) {
      this.detach(previous);
    }
    return next.tile;
  }
}
