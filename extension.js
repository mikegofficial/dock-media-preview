import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MprisMonitor} from './mpris.js';
import {MediaPreviewPopup} from './previewPopup.js';
import {SpotifyApi} from './spotifyApi.js';

const HOVER_SHOW_DELAY_MS = 200;
const HOVER_HIDE_DELAY_MS = 280;

export default class DockMediaPreviewExtension extends Extension {
    enable() {
        this._docks = new Map();
        this._trackedItems = new Map();
        this._lockedDock = null;
        this._hoveredItem = null;
        this._hoveredDock = null;

        this._showTimeoutId = 0;
        this._hideTimeoutId = 0;
        this._rescanTimeoutId = 0;

        this._mpris = new MprisMonitor(busName => {
            if (!this._popup?.isOpen)
                return;
            if (this._popup.playerBusName === busName) {
                const player = this._mpris.findPlayerForApp(this._hoveredItem?.child?.app);
                if (!player)
                    this._closePopup();
                else
                    this._popup.update();
            }
        });

        this._spotifyApi = new SpotifyApi({
            onAuthChanged: () => {
                if (this._popup?.isOpen)
                    this._popup.refreshLikeState();
            },
        });

        this._popup = new MediaPreviewPopup({
            extensionPath: this.path,
            spotifyApi: this._spotifyApi,
            onHoverChanged: hovered => {
                if (hovered)
                    this._cancelHide();
                else
                    this._scheduleHide();
            },
            onRequestClose: () => this._closePopup(),
            onOpenPreferences: () => {
                try {
                    this.openPreferences();
                } catch (e) {
                    console.warn(`[dock-media-preview] Could not open preferences: ${e.message}`);
                }
            },
        });

        this._overviewShowingId = Main.overview.connect('showing', () => {
            this._closePopup(false);
        });

        this._uiGroupAddedId = Main.uiGroup.connect('child-added', (_parent, child) => {
            if (child?.name === 'dashtodockContainer')
                this._attachDock(child);
        });

        this._uiGroupRemovedId = Main.uiGroup.connect('child-removed', (_parent, child) => {
            if (this._docks.has(child))
                this._detachDock(child);
        });

        this._scanDocks();
    }

    disable() {
        this._cancelShow();
        this._cancelHide();
        if (this._rescanTimeoutId) {
            GLib.source_remove(this._rescanTimeoutId);
            this._rescanTimeoutId = 0;
        }

        if (this._overviewShowingId) {
            Main.overview.disconnect(this._overviewShowingId);
            this._overviewShowingId = 0;
        }
        if (this._uiGroupAddedId) {
            Main.uiGroup.disconnect(this._uiGroupAddedId);
            this._uiGroupAddedId = 0;
        }
        if (this._uiGroupRemovedId) {
            Main.uiGroup.disconnect(this._uiGroupRemovedId);
            this._uiGroupRemovedId = 0;
        }

        this._closePopup(false);

        for (const dock of [...this._docks.keys()])
            this._detachDock(dock);

        this._popup?.destroy();
        this._popup = null;

        this._spotifyApi?.destroy();
        this._spotifyApi = null;

        this._mpris?.destroy();
        this._mpris = null;

        this._hoveredItem = null;
        this._hoveredDock = null;
    }

    _scanDocks() {
        for (const child of Main.uiGroup.get_children()) {
            if (child?.name === 'dashtodockContainer')
                this._attachDock(child);
        }
    }

    _attachDock(dock) {
        if (this._docks.has(dock))
            return;

        const dashBox = dock.dash?._box;
        if (!dashBox) {
            // Dash might still be initializing on the same tick
            if (!this._rescanTimeoutId) {
                this._rescanTimeoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._rescanTimeoutId = 0;
                    this._scanDocks();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        const record = {
            dashBox,
            addedId: dashBox.connect('child-added', (_box, item) => this._trackItem(dock, item)),
            removedId: dashBox.connect('child-removed', (_box, item) => this._untrackItem(item)),
            destroyId: dock.connect('destroy', () => this._detachDock(dock)),
        };

        this._docks.set(dock, record);

        for (const item of dashBox.get_children())
            this._trackItem(dock, item);
    }

    _detachDock(dock) {
        const record = this._docks.get(dock);
        if (!record)
            return;

        if (this._lockedDock === dock)
            this._releaseDockVisibility();

        if (record.dashBox) {
            if (record.addedId)
                record.dashBox.disconnect(record.addedId);
            if (record.removedId)
                record.dashBox.disconnect(record.removedId);
            for (const item of record.dashBox.get_children())
                this._untrackItem(item);
        }
        if (record.destroyId) {
            try {
                dock.disconnect(record.destroyId);
            } catch {
                // Dock may already be disposing
            }
        }

        this._docks.delete(dock);
    }

    _trackItem(dock, item) {
        if (!item || this._trackedItems.has(item))
            return;

        const appIcon = item.child;
        if (!appIcon?.app)
            return;

        const hoverId = appIcon.connect('notify::hover', () => {
            if (appIcon.hover)
                this._onIconHoverEnter(dock, item, appIcon);
            else
                this._onIconHoverLeave(item);
        });

        const pressId = appIcon.connect('button-press-event', () => {
            this._cancelShow();
            if (this._popup?.isOpen)
                this._closePopup(false);
            return Clutter.EVENT_PROPAGATE;
        });

        let menuStateId = 0;
        try {
            menuStateId = appIcon.connect('menu-state-changed', (_icon, opened) => {
                if (opened) {
                    this._cancelShow();
                    if (this._popup?.isOpen)
                        this._closePopup(false);
                }
            });
        } catch {
            // Some icon subclasses may not define menu-state-changed
        }

        const destroyId = item.connect('destroy', () => {
            this._untrackItem(item);
        });

        this._trackedItems.set(item, {
            dock,
            appIcon,
            hoverId,
            pressId,
            menuStateId,
            destroyId,
        });
    }

    _untrackItem(item) {
        const record = this._trackedItems.get(item);
        if (!record)
            return;

        if (this._hoveredItem === item) {
            this._hoveredItem = null;
            this._hoveredDock = null;
            this._closePopup(false);
        }

        try {
            if (record.hoverId)
                record.appIcon.disconnect(record.hoverId);
            if (record.pressId)
                record.appIcon.disconnect(record.pressId);
            if (record.menuStateId)
                record.appIcon.disconnect(record.menuStateId);
        } catch {
            // Actor may already be destroyed
        }
        try {
            if (record.destroyId)
                item.disconnect(record.destroyId);
        } catch {
            // Item may already be destroyed
        }

        this._trackedItems.delete(item);
    }

    _getDockSide(dock) {
        if (typeof dock._position === 'number')
            return dock._position;
        if (dock.has_style_class_name?.('left'))
            return St.Side.LEFT;
        if (dock.has_style_class_name?.('right'))
            return St.Side.RIGHT;
        if (dock.has_style_class_name?.('top'))
            return St.Side.TOP;
        return St.Side.BOTTOM;
    }

    _onIconHoverEnter(dock, item, appIcon) {
        if (Main.overview.visible)
            return;

        const player = this._mpris?.findPlayerForApp(appIcon.app);
        if (!player) {
            // Hovering a different non-media icon closes any open media preview promptly
            if (this._popup?.isOpen)
                this._closePopup();
            return;
        }

        this._cancelHide();
        this._hoveredItem = item;
        this._hoveredDock = dock;

        if (this._popup?.isOpen && this._popup.sourceActor === appIcon)
            return;

        this._cancelShow();
        const delay = this._popup?.isOpen ? 40 : HOVER_SHOW_DELAY_MS;
        this._showTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._showTimeoutId = 0;
            if (!appIcon.hover || Main.overview.visible)
                return GLib.SOURCE_REMOVE;

            const activePlayer = this._mpris?.findPlayerForApp(appIcon.app);
            if (!activePlayer)
                return GLib.SOURCE_REMOVE;

            // Hide Dash to Dock's plain text tooltip so it doesn't overlap our preview card
            item.hideLabel?.();
            item.label?.hide();

            this._lockDockVisibility(dock);
            this._popup.open({
                sourceActor: appIcon,
                app: appIcon.app,
                player: activePlayer,
                arrowSide: this._getDockSide(dock),
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _onIconHoverLeave(item) {
        if (this._hoveredItem === item)
            this._cancelShow();

        if (this._popup?.isOpen)
            this._scheduleHide();
    }

    _scheduleHide() {
        this._cancelHide();
        this._hideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_HIDE_DELAY_MS, () => {
            this._hideTimeoutId = 0;
            const iconHovered = Boolean(this._hoveredItem?.child?.hover);
            const popupHovered = Boolean(this._popup?.isHovered);
            if (!iconHovered && !popupHovered)
                this._closePopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelShow() {
        if (this._showTimeoutId) {
            GLib.source_remove(this._showTimeoutId);
            this._showTimeoutId = 0;
        }
    }

    _cancelHide() {
        if (this._hideTimeoutId) {
            GLib.source_remove(this._hideTimeoutId);
            this._hideTimeoutId = 0;
        }
    }

    _lockDockVisibility(dock) {
        if (this._lockedDock === dock)
            return;
        this._releaseDockVisibility();
        if (dock?.dash) {
            this._lockedDock = dock;
            dock.dash.requiresVisibility = true;
        }
    }

    _releaseDockVisibility() {
        if (this._lockedDock?.dash) {
            try {
                this._lockedDock.dash.requiresVisibility = false;
            } catch {
                // Dock may have been destroyed
            }
        }
        this._lockedDock = null;
    }

    _closePopup(animate = true) {
        this._cancelShow();
        this._cancelHide();
        this._popup?.close(animate);
        this._releaseDockVisibility();
    }
}
