import { log, warn } from './log';
import * as steam from './steam';

// The "last online" times of offline friends. At login, Steam asks its server for the states
// of all friends. Since December 2026 the answer for a friend who is offline is only that:
// offline, without the time. Steam's friends list then shows "Offline" instead of "Last
// online: ..." and cannot sort by it. The server still sends the time when asked for the
// details of a friend, so the plugin has Steam do that.

/** Friends that go offline are collected this long: the server needs a moment as well (ms). */
const WENT_OFFLINE_DELAY = 2000;
const STORE_LOOKUP_INTERVAL = 1000; // ms
const STORE_LOOKUP_ATTEMPTS = 60;

type Method = ((...args: any[]) => any) & { __bfcOriginal?: (...args: any[]) => any };

const isOffline = (friend: any): boolean => !!friend?.is_friend && !friend.persona?.is_online;

class LastOnline {
	private store: any;
	private callbacks: { Unregister(): void }[] = [];
	private readonly wentOffline = new Set<any>();
	private offlineTimer: number | undefined;
	private lookupTimer: number | undefined;
	private disposed = false;

	install(attempt = 0) {
		this.lookupTimer = undefined;
		if (this.disposed) return;
		const store = steam.friendStore();
		if (!store?.m_bInitialPersonaStatesLoaded) {
			if (attempt < STORE_LOOKUP_ATTEMPTS) this.lookupTimer = window.setTimeout(() => this.install(attempt + 1), STORE_LOOKUP_INTERVAL);
			else warn('Steam did not load its friends, "last online" times may be missing');
			return;
		}
		if (typeof store.RequestFriendPersonaStates !== 'function' || typeof store.SubscribeToMissingPersonaStates !== 'function') {
			warn("Steam's friend store has changed, \"last online\" times may be missing");
			return;
		}
		this.store = store;

		// Steam asks for the states of all friends after every login, also when it reconnects.
		const self = this;
		const current: Method = store.RequestFriendPersonaStates;
		// A plugin restart that could not clean up leaves its wrapper: wrap the original instead.
		const requestStates = current.__bfcOriginal ?? current;
		const wrapper: Method = async function (this: unknown, ...args: unknown[]) {
			const result = await requestStates.apply(this, args);
			self.requestAll();
			return result;
		};
		wrapper.__bfcOriginal = requestStates;
		store.RequestFriendPersonaStates = wrapper;

		// Steam reports a friend who quits a game and goes offline at once as a changed game only.
		const onChanged = (friend: any) => this.onFriendChanged(friend);
		this.callbacks = [
			store.AddPersonaStateChangedCallback?.(onChanged),
			store.AddPlayerGameChangedCallback?.((accountID: number) => onChanged(store.GetPlayer?.(accountID))),
		].filter(Boolean);

		this.requestAll();
	}

	dispose() {
		this.disposed = true;
		window.clearTimeout(this.lookupTimer);
		window.clearTimeout(this.offlineTimer);
		this.wentOffline.clear();
		for (const callback of this.callbacks) callback.Unregister();
		this.callbacks = [];
		const store = this.store;
		this.store = undefined;
		// The own property shadows the method of Steam's class: removing it restores Steam's.
		if (store && Object.prototype.hasOwnProperty.call(store, 'RequestFriendPersonaStates') && store.RequestFriendPersonaStates?.__bfcOriginal) {
			delete store.RequestFriendPersonaStates;
		}
	}

	private onFriendChanged(friend: any) {
		// Called by Steam while it handles a message of its server: must not throw.
		try {
			if (!isOffline(friend)) return;
			this.wentOffline.add(friend);
			this.offlineTimer ??= window.setTimeout(() => {
				this.offlineTimer = undefined;
				const friends = Array.from(this.wentOffline);
				this.wentOffline.clear();
				this.request(friends);
			}, WENT_OFFLINE_DELAY);
		} catch (e) {
			warn('handling a friend that went offline failed', e);
		}
	}

	private requestAll() {
		this.request(this.store?.all_friends ?? []);
	}

	private request(friends: any[]) {
		if (this.disposed) return;
		try {
			const offline = friends.filter(isOffline);
			if (!offline.length) return;
			steam.requestFriendDetails(offline);
			log(`requested the "last online" times of ${offline.length} friends`);
		} catch (e) {
			warn('requesting "last online" times failed', e);
		}
	}
}

export const lastOnline = new LastOnline();

export function initLastOnline() {
	lastOnline.install();
}
