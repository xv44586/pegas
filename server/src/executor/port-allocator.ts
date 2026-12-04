export class PortAllocator {
  readonly #inUse = new Set<number>();

  constructor(
    private readonly minPort = 3100,
    private readonly maxPort = 3999,
  ) {}

  allocatePair(): { api: number; web: number; release: () => void } {
    const api = this.#claimOne();
    let web: number;
    try {
      web = this.#claimOne();
    } catch (err) {
      this.#inUse.delete(api);
      throw err;
    }
    let released = false;
    return {
      api,
      web,
      release: () => {
        if (released) return;
        released = true;
        this.#inUse.delete(api);
        this.#inUse.delete(web);
      },
    };
  }

  #claimOne(): number {
    for (let p = this.minPort; p <= this.maxPort; p += 1) {
      if (!this.#inUse.has(p)) {
        this.#inUse.add(p);
        return p;
      }
    }
    throw new Error('PortAllocator exhausted available ports.');
  }
}
