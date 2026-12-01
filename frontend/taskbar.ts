import { FlyoutContainer, flyout } from './flyout';
import { log, warn } from './log';
import { getSettings, onSettingsChanged } from './settings';
import * as steam from './steam';

// New messages while the Steam window is closed to the tray or minimized: Steam shows up
// in the taskbar and flashes, and bringing it back opens the friends list with the chat of
// the newest message.
//
// Steam decides per message whether a window flashes (its "Flash window when I receive a
// chat message" setting, Do Not Disturb, the notification settings of group chats), but it
// only flashes a window that already shows the chat. This takes over that decision for chats
// that would open in the Steam window (in the flyout, or with nothing open yet), by wrapping
// two methods of Steam's chat UI store at runtime: FlashChatWindow, and IsChatWindowMinimized
// for "Only when minimized".

/** A restore within this time after a request to show a chat (notification click) keeps that chat (ms). */
const SHOW_REQUEST_WINDOW = 2000;
/** How long a visible window may still report itself minimized while it comes back. */
const RESTORE_POLL_INTERVAL = 50; // ms
const RESTORE_POLL_ATTEMPTS = 20;
const STORE_LOOKUP_INTERVAL = 1000; // ms
const STORE_LOOKUP_ATTEMPTS = 60;

type Method = ((...args: any[]) => any) & { __bfcOriginal?: (...args: any[]) => any };

interface PendingChat {
	/** Steam counted the chat as unread at some point: once it no longer does, it was read. */
	seenUnread: boolean;
}

function windowApi(win: Window | undefined): any {
	return (win as any)?.SteamClient?.Window;
}

function isShown(win: Window): boolean {
	return win.document.visibilityState === 'visible';
}

class TaskbarAlert {
	/** Chats Steam flashed for while its window was closed, the newest message last. */
	private readonly pending = new Map<any, PendingChat>();
	/** The Steam window that flashes. */
	private alertWindow: Window | undefined;
	private lastChatShowRequest = 0;
	private store: any;
	private lookupTimer: number | undefined;
	private pruneScheduled = false;
	private confirmingRestore = false;
	private disposed = false;

	install(attempt = 0) {
		this.lookupTimer = undefined;
		if (this.disposed) return;
		const store = steam.uiStore();
		if (typeof store?.FlashChatWindow !== 'function' || typeof store?.IsChatWindowMinimized !== 'function') {
			if (attempt < STORE_LOOKUP_ATTEMPTS) this.lookupTimer = window.setTimeout(() => this.install(attempt + 1), STORE_LOOKUP_INTERVAL);
			else warn("Steam's chat UI store not found, new messages do not show in the taskbar");
			return;
		}
		const self = this;
		// A plugin restart that could not clean up leaves its wrapper: wrap the original instead.
		const flash = original(store.FlashChatWindow);
		const isMinimized = original(store.IsChatWindowMinimized);

		const flashWrapper: Method = function (this: unknown, chat: unknown, on: unknown) {
			const result = flash.call(this, chat, on);
			try {
				self.onFlash(chat, !!on);
			} catch (e) {
				warn('taskbar: handling a flash request failed', e);
			}
			return result;
		};
		const isMinimizedWrapper: Method = function (this: unknown, chat: unknown) {
			try {
				// Closed to the tray counts as minimized, also for chats without a window yet.
				if (self.showsInTaskbar(chat)) return Promise.resolve(true);
			} catch (e) {
				warn('taskbar: checking the Steam window failed', e);
			}
			return isMinimized.call(this, chat);
		};
		flashWrapper.__bfcOriginal = flash;
		isMinimizedWrapper.__bfcOriginal = isMinimized;
		store.FlashChatWindow = flashWrapper;
		store.IsChatWindowMinimized = isMinimizedWrapper;
		this.store = store;
		log('taskbar: watching for new messages while Steam is closed');
	}

	dispose() {
		this.disposed = true;
		if (this.lookupTimer !== undefined) window.clearTimeout(this.lookupTimer);
		this.lookupTimer = undefined;
		const store = this.store;
		this.store = undefined;
		// Own properties shadow the methods of Steam's class: removing them restores Steam's.
		for (const name of ['FlashChatWindow', 'IsChatWindowMinimized']) {
			if (store && Object.prototype.hasOwnProperty.call(store, name) && store[name]?.__bfcOriginal) delete store[name];
		}
		this.stopAlert();
	}

	/** Patch #3 (hooks.ts): Steam shows the friends list for a chat, e.g. for a click on its notification. */
	onChatShowRequest() {
		this.lastChatShowRequest = Date.now();
	}

	/** Patch #9: Steam updated its unread counters, maybe for messages read on another device. */
	onUnreadMessagesChanged() {
		if (!this.pending.size || this.pruneScheduled) return;
		this.pruneScheduled = true;
		window.setTimeout(() => {
			this.pruneScheduled = false;
			this.prune();
		}, 0);
	}

	applySettings() {
		if (!getSettings().taskbarAlert && this.pending.size) {
			this.pending.clear();
			this.endAlert('switched off in settings');
		}
	}

	/** True when a message in `chat` makes the closed Steam window show up in the taskbar. */
	private showsInTaskbar(chat: any): boolean {
		if (!chat || !getSettings().taskbarAlert || steam.friendsApp()?.IsGamepadUIActive?.()) return false;
		const win = steam.getMainWindowPopup()?.window as Window | undefined;
		if (!win || isShown(win)) return false;
		// A chat in a window of its own: Steam flashes that window.
		const container = this.store?.GetAppContainerForChat?.(chat);
		return !container || !!container.BIsClosed?.() || container instanceof FlyoutContainer;
	}

	private onFlash(chat: any, on: boolean) {
		if (!on) {
			// The chat was read (here, or on another device).
			if (this.pending.delete(chat) && !this.pending.size) this.endAlert('messages read');
			return;
		}
		if (!this.showsInTaskbar(chat)) return;
		const win = steam.getMainWindowPopup()!.window as Window;
		// The newest message goes last.
		this.pending.delete(chat);
		this.pending.set(chat, { seenUnread: false });
		this.watch(win);
		const api = windowApi(win);
		Promise.resolve(api?.IsWindowMinimized?.() ?? true)
			.then((minimized: boolean) => {
				if (this.alertWindow !== win || !this.pending.size || win.closed || isShown(win)) return;
				log('taskbar: new message while Steam is closed', { minimized, chats: this.pending.size });
				if (!minimized) {
					// Hidden in the tray. Steam (SDL) only remembers a minimize for a hidden window,
					// so show and minimize it at once: it appears minimized in the taskbar, without
					// showing up on screen or taking the keyboard from the window in front.
					api?.ShowWindow?.();
					api?.Minimize?.();
				}
				api?.SetWindowFlashing?.(true);
			})
			.catch((e: unknown) => warn('taskbar: could not show Steam in the taskbar', e));
	}

	private watch(win: Window) {
		if (this.alertWindow === win) return;
		this.unwatch();
		this.alertWindow = win;
		win.document.addEventListener('visibilitychange', this.onVisibilityChange);
		win.addEventListener('unload', this.onUnload);
	}

	private unwatch() {
		const win = this.alertWindow;
		this.alertWindow = undefined;
		if (!win) return;
		try {
			win.document.removeEventListener('visibilitychange', this.onVisibilityChange);
			win.removeEventListener('unload', this.onUnload);
		} catch {
			/* window gone */
		}
	}

	private readonly onUnload = () => {
		this.pending.clear();
		this.unwatch();
	};

	/**
	 * The page became visible: maybe the Steam window came back (taskbar click, tray icon,
	 * notification), maybe only for the moment it took to show it minimized in the taskbar.
	 * A window that comes back reports itself visible while it is still minimized, with its
	 * old size and scale, so only a restored window counts.
	 */
	private readonly onVisibilityChange = () => {
		const win = this.alertWindow;
		if (!win || !isShown(win) || this.confirmingRestore) return;
		this.confirmRestore(win, 0);
	};

	private confirmRestore(win: Window, attempt: number) {
		this.confirmingRestore = true;
		Promise.resolve(windowApi(win)?.IsWindowMinimized?.() ?? false)
			.then((minimized: boolean) => {
				// Back in the taskbar, or the alert ended meanwhile.
				if (this.alertWindow !== win || win.closed || !isShown(win)) {
					this.confirmingRestore = false;
				} else if (!minimized) {
					this.confirmingRestore = false;
					this.onRestored(win);
				} else if (attempt < RESTORE_POLL_ATTEMPTS) {
					win.setTimeout(() => this.confirmRestore(win, attempt + 1), RESTORE_POLL_INTERVAL);
				} else this.confirmingRestore = false;
			})
			.catch((e: unknown) => {
				this.confirmingRestore = false;
				warn('taskbar: could not check the Steam window', e);
			});
	}

	private onRestored(win: Window) {
		const chats = Array.from(this.pending.keys());
		const chat = chats[chats.length - 1];
		this.stopAlert();
		if (!chat || !getSettings().taskbarAlert) return;
		// A click on a message notification opens its own chat.
		if (Date.now() - this.lastChatShowRequest < SHOW_REQUEST_WINDOW) {
			log('taskbar: Steam opened for a chat, keeping it');
			return;
		}
		log('taskbar: Steam opened after new messages, showing the chat with the newest one');
		// Once the window draws in its restored size.
		win.requestAnimationFrame(() => {
			try {
				flyout.showFriendsListWithChat(win, chat);
			} catch (e) {
				warn('taskbar: could not open the chat', e);
			}
		});
	}

	/** Forgets chats Steam no longer counts as unread (read on another device). */
	private prune() {
		if (!this.pending.size) return;
		const chats = steam.getUnreadChats(steam.desktopContext());
		if (!chats) return;
		const unread = new Set(chats);
		for (const [chat, state] of this.pending) {
			if (unread.has(chat)) state.seenUnread = true;
			else if (state.seenUnread) this.pending.delete(chat);
		}
		if (!this.pending.size) this.endAlert('messages read');
	}

	/**
	 * All messages were read without opening Steam (e.g. on another device): it stops flashing.
	 * It stays minimized in the taskbar: hidden again, it would be hidden and minimized at once,
	 * which looks the same as minimized from here, so the next message could not bring it back.
	 */
	private endAlert(reason: string) {
		if (this.alertWindow) log(`taskbar: ${reason}, Steam stops flashing`);
		this.stopAlert();
	}

	private stopAlert() {
		const win = this.alertWindow;
		this.pending.clear();
		this.unwatch();
		try {
			if (win && !win.closed) windowApi(win)?.SetWindowFlashing?.(false);
		} catch (e) {
			warn('taskbar: could not stop flashing', e);
		}
	}
}

/** Steam's own method behind a wrapper of this plugin. */
function original(method: Method): Method {
	return method.__bfcOriginal ?? method;
}

export const taskbarAlert = new TaskbarAlert();

export function initTaskbarAlert() {
	taskbarAlert.install();
	onSettingsChanged((_settings, key) => {
		if (key === 'taskbarAlert' || key === null) taskbarAlert.applySettings();
	});
}
