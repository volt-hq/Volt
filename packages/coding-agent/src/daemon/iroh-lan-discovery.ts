import { announceLanHost, type LanAnnouncement, type LanBinding, lanBinding } from "./iroh-lan-announcement.ts";
import type { IrohBoundEndpointLike, IrohWatchHandleLike } from "./iroh-native.ts";

export interface LanDiscoveryDependencies {
	announce?: typeof announceLanHost;
	interfaces?: () => Parameters<typeof lanBinding>[2];
}

/** One monitor per endpoint. Never wait on mDNS probing in the daemon's start, save or stop path. */
export class IrohLanDiscovery {
	private readonly endpoint: IrohBoundEndpointLike;
	private readonly readPort: () => number | undefined;
	private readonly dependencies: LanDiscoveryDependencies;
	private readonly warn: () => void;
	private watch?: IrohWatchHandleLike;
	private current?: { binding: LanBinding; ad: LanAnnouncement };
	private pending = Promise.resolve();
	private enabled = false;
	private stopped = false;

	constructor(
		endpoint: IrohBoundEndpointLike,
		readPort: () => number | undefined,
		dependencies: LanDiscoveryDependencies,
		warn: () => void,
	) {
		this.endpoint = endpoint;
		this.readPort = readPort;
		this.dependencies = dependencies;
		this.warn = warn;
	}

	setEnabled(enabled: boolean): void {
		if (this.stopped || this.enabled === enabled) return;
		this.enabled = enabled;
		if (enabled) {
			this.enqueue(async () => {
				if (!this.enabled || !this.endpoint.watchAddr) return;
				// The callback is an invalidation, not an authoritative (possibly queued) snapshot.
				this.watch = this.endpoint.watchAddr(() => this.enqueue(() => this.refresh()));
				await this.refresh();
			});
		} else {
			this.enqueue(async () => {
				const watch = this.watch;
				this.watch = undefined;
				await Promise.all([this.withdraw(), watch?.stop()]);
			});
		}
	}

	stop(): Promise<void> {
		this.setEnabled(false);
		this.stopped = true;
		return this.pending;
	}

	private enqueue(operation: () => Promise<void>): void {
		if (!this.stopped) this.pending = this.pending.then(operation).catch(this.warn);
	}

	private async withdraw(): Promise<void> {
		const previous = this.current;
		this.current = undefined;
		await previous?.ad.stop();
	}

	private async refresh(): Promise<void> {
		if (!this.enabled || !this.watch) return;
		let binding: LanBinding | undefined;
		try {
			binding = lanBinding(
				this.readPort(),
				this.endpoint.addr().directAddresses(),
				this.dependencies.interfaces?.(),
			);
		} catch {
			this.warn();
		}
		const previous = this.current?.binding;
		if (previous && previous.port === binding?.port && previous.addresses.join() === binding.addresses.join()) return;
		if (previous) {
			await this.withdraw();
			// The endpoint or pairing may have changed while goodbyes were being sent.
			return this.refresh();
		}
		if (!binding) return;
		const ad = (this.dependencies.announce ?? announceLanHost)(this.endpoint.id().toString(), binding);
		this.current = { binding, ad };
		void ad.ready.catch(() => {
			this.enqueue(async () => {
				if (this.current?.ad !== ad) return;
				this.warn();
				await this.withdraw();
			});
		});
	}
}
