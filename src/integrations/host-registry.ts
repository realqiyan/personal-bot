import { requireThat } from "../common/validation.js";

/** Registries with host keys retain registration order when replacing an adapter. */
export class HostRegistry<T extends { readonly host: string }> {
  readonly #adapters = new Map<string, T>();

  constructor(initial: readonly T[], private readonly invalidHost: string) {
    for (const adapter of initial) this.register(adapter);
  }

  register(adapter: T): this {
    requireThat(typeof adapter.host === "string" && adapter.host.length > 0, this.invalidHost);
    this.#adapters.set(adapter.host, adapter);
    return this;
  }

  unregister(host: string): boolean {
    return this.#adapters.delete(host);
  }

  get(host: string): T | undefined {
    return this.#adapters.get(host);
  }

  list(): string[] {
    return [...this.#adapters.keys()];
  }
}
