import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ART_SIZE = 44;
const ART_CACHE_LIMIT = 16;

export class MediaPreviewPopup {
    constructor({extensionPath, spotifyApi, onHoverChanged, onRequestClose, onOpenPreferences}) {
        this._extensionPath = extensionPath;
        this._spotifyApi = spotifyApi;
        this._onHoverChanged = onHoverChanged;
        this._onRequestClose = onRequestClose;
        this._onOpenPreferences = onOpenPreferences;

        this._saveIconGicon = this._loadLocalIcon('spotify-save-symbolic.svg');
        this._savedIconGicon = this._loadLocalIcon('spotify-saved.svg');

        this._boxPointer = null;
        this._arrowSide = null;
        this._sourceActor = null;
        this._app = null;
        this._player = null;
        this._window = null;
        this._windowTitleId = 0;

        this._titleLabel = null;
        this._subtitleLabel = null;
        this._artBin = null;
        this._saveBtn = null;
        this._saveIcon = null;
        this._statusLabel = null;
        this._prevBtn = null;
        this._playPauseBtn = null;
        this._playPauseIcon = null;
        this._nextBtn = null;

        this._currentArtUrl = '';
        this._currentTrackId = null;
        this._isTrackSaved = null; // null = unknown, true = saved, false = unsaved
        this._saveBusy = false;
        this._authExpired = false;
        this._checkSeq = 0;

        this._artCache = new Map();
        this._soupSession = new Soup.Session({timeout: 5});
        this._artCancellable = null;

        this._stagePressId = 0;
        this._isOpen = false;
    }

    _loadLocalIcon(filename) {
        try {
            const path = GLib.build_filenamev([this._extensionPath, 'icons', filename]);
            return Gio.FileIcon.new(Gio.File.new_for_path(path));
        } catch {
            return null;
        }
    }

    get isOpen() {
        return this._isOpen;
    }

    get isHovered() {
        return Boolean(this._boxPointer?.hover);
    }

    get sourceActor() {
        return this._sourceActor;
    }

    get playerBusName() {
        return this._player?.busName ?? null;
    }

    open({sourceActor, app, player, arrowSide}) {
        if (!sourceActor?.mapped || !app || !player)
            return;

        // Rebuild BoxPointer if dock side changed or doesn't exist yet
        if (!this._boxPointer || this._arrowSide !== arrowSide)
            this._createBoxPointer(arrowSide);

        this._detachWindowSignals();
        this._sourceActor = sourceActor;
        this._app = app;
        this._player = player;
        this._window = this._pickWindow(sourceActor, app);
        this._currentArtUrl = '';
        this._currentTrackId = null;
        this._isTrackSaved = null;
        this._saveBusy = false;
        this._authExpired = false;

        if (this._window) {
            this._windowTitleId = this._window.connect('notify::title', () => {
                this._updateFromPlayer();
            });
        }

        this._buildContent();
        this._updateFromPlayer();

        this._boxPointer.setPosition(sourceActor, 0.5);
        if (!this._isOpen) {
            this._isOpen = true;
            this._boxPointer.open(BoxPointer.PopupAnimation.FULL);
            this._connectStagePress();
        }
    }

    update() {
        if (!this._isOpen || !this._player)
            return;
        this._updateFromPlayer();
    }

    refreshLikeState() {
        if (!this._isOpen || !this._player)
            return;
        this._authExpired = false;
        this._currentTrackId = null;
        this._syncSaveButton(true);
    }

    close(animate = true) {
        this._cancelArtLoad();
        this._disconnectStagePress();
        this._detachWindowSignals();

        this._isOpen = false;
        this._sourceActor = null;
        this._app = null;
        this._player = null;
        this._window = null;
        this._currentArtUrl = '';
        this._currentTrackId = null;
        this._isTrackSaved = null;
        this._saveBusy = false;
        this._checkSeq++;

        if (this._boxPointer) {
            this._boxPointer.close(
                animate ? BoxPointer.PopupAnimation.FADE : BoxPointer.PopupAnimation.NONE
            );
        }
    }

    _createBoxPointer(arrowSide) {
        if (this._boxPointer) {
            this._boxPointer.destroy();
            this._boxPointer = null;
        }

        this._arrowSide = arrowSide;
        this._boxPointer = new BoxPointer.BoxPointer(arrowSide);
        this._boxPointer.add_style_class_name('popup-menu-boxpointer');
        this._boxPointer.add_style_class_name('popup-menu');
        this._boxPointer.add_style_class_name('dock-media-preview-boxpointer');
        this._boxPointer.reactive = true;
        this._boxPointer.track_hover = true;
        this._boxPointer.hide();

        this._boxPointer.connect('notify::hover', () => {
            this._onHoverChanged?.(this._boxPointer?.hover ?? false);
        });

        Main.uiGroup.add_child(this._boxPointer);
    }

    _pickWindow(sourceActor, app) {
        let windows = [];
        if (typeof sourceActor.getInterestingWindows === 'function')
            windows = sourceActor.getInterestingWindows();
        if (!windows || windows.length === 0)
            windows = app.get_windows?.() ?? [];

        if (windows.length === 0)
            return null;

        const activeWs = global.workspace_manager.get_active_workspace();
        const onCurrent = windows.find(w => w.located_on_workspace?.(activeWs));
        return onCurrent ?? windows[0];
    }

    _buildContent() {
        const root = new St.BoxLayout({
            style_class: 'popup-menu-content dock-media-preview-content',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });

        // Minimal top row: clickable album art + title/artist, plus Spotify save/liked button
        const header = new St.BoxLayout({
            style_class: 'dock-media-preview-header',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
        });

        const trackRow = new St.BoxLayout({
            style_class: 'dock-media-preview-track-row',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._artBin = new St.Bin({
            style_class: 'dock-media-preview-art-bin',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._setFallbackHeaderIcon();

        const titleBox = new St.BoxLayout({
            style_class: 'dock-media-preview-titles',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._titleLabel = new St.Label({
            style_class: 'dock-media-preview-title',
            text: this._app.get_name?.() ?? 'Media',
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._subtitleLabel = new St.Label({
            style_class: 'dock-media-preview-subtitle',
            text: '',
        });
        this._subtitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        titleBox.add_child(this._titleLabel);
        titleBox.add_child(this._subtitleLabel);

        trackRow.add_child(this._artBin);
        trackRow.add_child(titleBox);

        const trackBtn = new St.Button({
            style_class: 'dock-media-preview-track-btn',
            x_expand: true,
            can_focus: true,
            child: trackRow,
        });
        trackBtn.connect('clicked', () => {
            const win = this._window;
            const app = this._app;
            this._onRequestClose?.();
            if (win)
                Main.activateWindow(win);
            else
                app?.activate();
        });

        header.add_child(trackBtn);

        // Save / Liked Songs toggle button (circle with + or circle with checkmark)
        this._saveIcon = new St.Icon({
            icon_size: 20,
            style_class: 'dock-media-preview-save-icon',
        });
        if (this._saveIconGicon)
            this._saveIcon.gicon = this._saveIconGicon;
        else
            this._saveIcon.icon_name = 'list-add-symbolic';

        this._saveBtn = new St.Button({
            style_class: 'dock-media-preview-save-btn',
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
            visible: false,
            child: this._saveIcon,
        });
        this._saveBtn.connect('clicked', () => {
            this._onSaveClicked();
        });
        header.add_child(this._saveBtn);

        root.add_child(header);

        // Subtle inline hint shown only on auth/network error
        this._statusLabel = new St.Label({
            style_class: 'dock-media-preview-status',
            text: '',
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._statusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        root.add_child(this._statusLabel);

        // Compact media controls bar: Previous | Play/Pause | Next
        const controls = new St.BoxLayout({
            style_class: 'dock-media-preview-controls',
            orientation: Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });

        this._prevBtn = new St.Button({
            style_class: 'dock-media-preview-ctrl-btn',
            can_focus: true,
            child: new St.Icon({
                icon_name: 'media-skip-backward-symbolic',
                icon_size: 16,
            }),
        });
        this._prevBtn.connect('clicked', () => {
            this._player?.previous();
        });

        this._playPauseIcon = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 18,
        });
        this._playPauseBtn = new St.Button({
            style_class: 'dock-media-preview-ctrl-btn dock-media-preview-play-btn',
            can_focus: true,
            child: this._playPauseIcon,
        });
        this._playPauseBtn.connect('clicked', () => {
            this._player?.playPause();
        });

        this._nextBtn = new St.Button({
            style_class: 'dock-media-preview-ctrl-btn',
            can_focus: true,
            child: new St.Icon({
                icon_name: 'media-skip-forward-symbolic',
                icon_size: 16,
            }),
        });
        this._nextBtn.connect('clicked', () => {
            this._player?.next();
        });

        controls.add_child(this._prevBtn);
        controls.add_child(this._playPauseBtn);
        controls.add_child(this._nextBtn);

        root.add_child(controls);

        this._boxPointer.bin.set_child(root);
    }

    _updateFromPlayer() {
        if (!this._player || !this._titleLabel)
            return;

        const title = this._player.title ||
            this._window?.get_title?.() ||
            this._app?.get_name?.() ||
            'Media';
        const subtitle = this._player.artist ||
            this._player.album ||
            this._player.playbackStatus ||
            '';

        this._titleLabel.set_text(title);
        this._subtitleLabel.set_text(subtitle);
        this._subtitleLabel.visible = subtitle.length > 0;

        if (this._playPauseIcon) {
            this._playPauseIcon.icon_name = this._player.isPlaying
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
        }

        if (this._prevBtn) {
            this._prevBtn.reactive = this._player.canGoPrevious;
            this._prevBtn.opacity = this._player.canGoPrevious ? 255 : 100;
        }
        if (this._playPauseBtn) {
            this._playPauseBtn.reactive = this._player.canPlayPause;
            this._playPauseBtn.opacity = this._player.canPlayPause ? 255 : 100;
        }
        if (this._nextBtn) {
            this._nextBtn.reactive = this._player.canGoNext;
            this._nextBtn.opacity = this._player.canGoNext ? 255 : 100;
        }

        this._loadAlbumArt(this._player.artUrl);
        this._syncSaveButton(false);
    }

    _syncSaveButton(forceCheck = false) {
        if (!this._saveBtn || !this._saveIcon)
            return;

        const trackId = this._player?.spotifyTrackId ?? null;
        if (!trackId) {
            this._saveBtn.visible = false;
            this._currentTrackId = null;
            this._isTrackSaved = null;
            this._setStatus('');
            return;
        }

        this._saveBtn.visible = true;

        if (!this._spotifyApi?.isConfigured) {
            this._currentTrackId = trackId;
            this._isTrackSaved = null;
            this._saveBusy = false;
            this._renderSaveButton();
            return;
        }

        if (!forceCheck && trackId === this._currentTrackId) {
            this._renderSaveButton();
            return;
        }

        this._currentTrackId = trackId;
        this._setStatus('');

        const cached = forceCheck ? null : this._spotifyApi.getCachedSaved(trackId);
        if (cached !== null) {
            this._isTrackSaved = cached;
            this._renderSaveButton();
            return;
        }

        this._isTrackSaved = null;
        this._renderSaveButton();

        const seq = ++this._checkSeq;
        this._spotifyApi.checkSaved(trackId, {force: forceCheck})
            .then(saved => {
                if (!this._isOpen || seq !== this._checkSeq || this._currentTrackId !== trackId)
                    return;
                this._authExpired = false;
                this._isTrackSaved = saved;
                this._setStatus('');
                this._renderSaveButton();
            })
            .catch(err => {
                if (!this._isOpen || seq !== this._checkSeq || this._currentTrackId !== trackId)
                    return;
                if (err?.message === 'AUTH_EXPIRED') {
                    this._authExpired = true;
                    this._setStatus('Reconnect Spotify (+ button)');
                } else if (err?.message !== 'NOT_CONFIGURED' && err?.message !== 'DESTROYED') {
                    console.warn(`[dock-media-preview] Failed to check Liked status: ${err.message}`);
                }
                this._renderSaveButton();
            });
    }

    _renderSaveButton() {
        if (!this._saveBtn || !this._saveIcon)
            return;

        this._saveBtn.remove_style_class_name('is-saved');
        this._saveBtn.remove_style_class_name('is-unconfigured');
        this._saveBtn.remove_style_class_name('is-loading');

        if (!this._spotifyApi?.isConfigured || this._authExpired) {
            if (this._saveIconGicon)
                this._saveIcon.gicon = this._saveIconGicon;
            this._saveBtn.add_style_class_name('is-unconfigured');
            this._saveBtn.accessible_name = 'Connect Spotify to save songs';
            this._saveBtn.reactive = true;
            return;
        }

        if (this._isTrackSaved === true) {
            if (this._savedIconGicon)
                this._saveIcon.gicon = this._savedIconGicon;
            this._saveBtn.add_style_class_name('is-saved');
            this._saveBtn.accessible_name = 'Remove from Liked Songs';
        } else {
            if (this._saveIconGicon)
                this._saveIcon.gicon = this._saveIconGicon;
            this._saveBtn.accessible_name = 'Save to Liked Songs';
        }

        if (this._saveBusy || this._isTrackSaved === null)
            this._saveBtn.add_style_class_name('is-loading');

        this._saveBtn.reactive = !this._saveBusy;
    }

    async _onSaveClicked() {
        if (this._saveBusy)
            return;

        const trackId = this._currentTrackId;
        if (!trackId)
            return;

        if (!this._spotifyApi?.isConfigured || this._authExpired) {
            this._onRequestClose?.();
            this._onOpenPreferences?.();
            return;
        }

        this._saveBusy = true;
        this._renderSaveButton();

        try {
            let currentlySaved = this._isTrackSaved;
            if (currentlySaved === null)
                currentlySaved = await this._spotifyApi.checkSaved(trackId, {force: true});

            const nextSaved = !currentlySaved;
            // Optimistic UI update
            this._isTrackSaved = nextSaved;
            this._renderSaveButton();

            await this._spotifyApi.setSaved(trackId, nextSaved);

            if (this._isOpen && this._currentTrackId === trackId) {
                this._isTrackSaved = nextSaved;
                this._setStatus('');
            }
        } catch (err) {
            if (this._isOpen && this._currentTrackId === trackId) {
                // Revert optimistic toggle if it failed
                if (this._isTrackSaved !== null)
                    this._isTrackSaved = !this._isTrackSaved;

                if (err?.message === 'AUTH_EXPIRED') {
                    this._authExpired = true;
                    this._setStatus('Reconnect Spotify (+ button)');
                } else if (err?.message !== 'DESTROYED') {
                    console.warn(`[dock-media-preview] Failed to toggle Liked status: ${err.message}`);
                    this._setStatus('Could not update Liked Songs');
                }
            }
        } finally {
            this._saveBusy = false;
            if (this._isOpen && this._currentTrackId === trackId)
                this._renderSaveButton();
        }
    }

    _setStatus(text) {
        if (!this._statusLabel)
            return;
        this._statusLabel.set_text(text || '');
        this._statusLabel.visible = Boolean(text);
    }

    _setFallbackHeaderIcon() {
        if (!this._artBin)
            return;
        const icon = this._app?.create_icon_texture?.(ART_SIZE - 4);
        if (icon)
            this._artBin.set_child(icon);
    }

    _loadAlbumArt(artUrl) {
        if (!artUrl) {
            this._currentArtUrl = '';
            this._setFallbackHeaderIcon();
            return;
        }

        if (artUrl === this._currentArtUrl)
            return;

        this._currentArtUrl = artUrl;
        this._cancelArtLoad();

        if (this._artCache.has(artUrl)) {
            this._applyArtBytes(this._artCache.get(artUrl));
            return;
        }

        if (artUrl.startsWith('file://')) {
            try {
                const file = Gio.File.new_for_uri(artUrl);
                this._artCancellable = new Gio.Cancellable();
                file.load_contents_async(this._artCancellable, (src, res) => {
                    try {
                        const [ok, contents] = src.load_contents_finish(res);
                        if (!ok || artUrl !== this._currentArtUrl || !this._isOpen)
                            return;
                        const bytes = GLib.Bytes.new(contents);
                        this._rememberArt(artUrl, bytes);
                        this._applyArtBytes(bytes);
                    } catch {
                        // Ignore cancellation or unreadable file
                    }
                });
            } catch {
                this._setFallbackHeaderIcon();
            }
            return;
        }

        if (artUrl.startsWith('http://') || artUrl.startsWith('https://')) {
            try {
                const msg = Soup.Message.new('GET', artUrl);
                if (!msg)
                    return;
                this._artCancellable = new Gio.Cancellable();
                this._soupSession.send_and_read_async(
                    msg,
                    GLib.PRIORITY_DEFAULT,
                    this._artCancellable,
                    (session, res) => {
                        try {
                            const bytes = session.send_and_read_finish(res);
                            if (!bytes || msg.status_code !== 200)
                                return;
                            if (artUrl !== this._currentArtUrl || !this._isOpen)
                                return;
                            this._rememberArt(artUrl, bytes);
                            this._applyArtBytes(bytes);
                        } catch {
                            // Ignore cancellation or network errors
                        }
                    }
                );
            } catch {
                this._setFallbackHeaderIcon();
            }
        }
    }

    _rememberArt(url, bytes) {
        if (this._artCache.size >= ART_CACHE_LIMIT) {
            const oldestKey = this._artCache.keys().next().value;
            this._artCache.delete(oldestKey);
        }
        this._artCache.set(url, bytes);
    }

    _applyArtBytes(bytes) {
        if (!this._artBin || !bytes)
            return;
        try {
            const gicon = Gio.BytesIcon.new(bytes);
            const icon = new St.Icon({
                gicon,
                icon_size: ART_SIZE,
                style_class: 'dock-media-preview-art-icon',
            });
            this._artBin.set_child(icon);
        } catch {
            this._setFallbackHeaderIcon();
        }
    }

    _cancelArtLoad() {
        if (this._artCancellable) {
            this._artCancellable.cancel();
            this._artCancellable = null;
        }
    }

    _connectStagePress() {
        this._disconnectStagePress();
        this._stagePressId = global.stage.connect('button-press-event', (_actor, event) => {
            if (!this._isOpen || !this._boxPointer)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (target && (this._boxPointer.contains(target) || this._sourceActor?.contains(target)))
                return Clutter.EVENT_PROPAGATE;
            this._onRequestClose?.();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _disconnectStagePress() {
        if (this._stagePressId) {
            global.stage.disconnect(this._stagePressId);
            this._stagePressId = 0;
        }
    }

    _detachWindowSignals() {
        if (this._window && this._windowTitleId)
            this._window.disconnect(this._windowTitleId);
        this._windowTitleId = 0;
    }

    destroy() {
        this.close(false);
        this._soupSession?.abort();
        this._soupSession = null;
        this._artCache.clear();
        if (this._boxPointer) {
            this._boxPointer.destroy();
            this._boxPointer = null;
        }
        this._spotifyApi = null;
        this._onHoverChanged = null;
        this._onRequestClose = null;
        this._onOpenPreferences = null;
    }
}
