import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const MprisRootInterface = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
  </interface>
</node>`;

const MprisPlayerInterface = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="PlayPause"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
  </interface>
</node>`;

const MprisRootProxy = Gio.DBusProxy.makeProxyWrapper(MprisRootInterface);
const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(MprisPlayerInterface);

function normalizeToken(str) {
    if (!str)
        return '';
    return str
        .toLowerCase()
        .replace(/\.desktop$/, '')
        .replace(/[^a-z0-9]+/g, '');
}

function appIdentifiers(app) {
    const tokens = new Set();
    if (!app)
        return tokens;

    const id = app.get_id?.() ?? '';
    const name = app.get_name?.() ?? '';

    const add = value => {
        const clean = normalizeToken(value);
        if (clean)
            tokens.add(clean);
    };

    if (id) {
        const baseId = id.replace(/\.desktop$/i, '');
        add(baseId);
        // Handle reverse-DNS Flatpak IDs like com.spotify.Client -> spotify, client
        const parts = baseId.split('.');
        for (const part of parts) {
            const lower = part.toLowerCase();
            if (lower && !['com', 'org', 'net', 'io', 'app', 'client', 'desktop', 'linux'].includes(lower))
                add(lower);
        }
    }

    if (name)
        add(name);

    return tokens;
}

class MprisPlayer {
    constructor(busName, onChanged) {
        this.busName = busName;
        this._onChanged = onChanged;
        this._destroyed = false;
        this._rootProxy = null;
        this._playerProxy = null;
        this._playerPropsId = 0;
        this._rootPropsId = 0;

        this.identity = '';
        this.desktopEntry = '';
        this.playbackStatus = 'Stopped';
        this.title = '';
        this.artist = '';
        this.album = '';
        this.artUrl = '';
        this.trackId = '';
        this.trackUrl = '';
        this.canGoPrevious = true;
        this.canGoNext = true;
        this.canPlayPause = true;

        this._initProxies();
    }

    _initProxies() {
        new MprisRootProxy(
            Gio.DBus.session,
            this.busName,
            MPRIS_PATH,
            (proxy, error) => {
                if (this._destroyed || error)
                    return;
                this._rootProxy = proxy;
                this._readRootProps();
                this._rootPropsId = proxy.connect('g-properties-changed', () => {
                    this._readRootProps();
                    this._onChanged?.(this.busName);
                });
                this._onChanged?.(this.busName);
            },
            null,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START
        );

        new MprisPlayerProxy(
            Gio.DBus.session,
            this.busName,
            MPRIS_PATH,
            (proxy, error) => {
                if (this._destroyed || error)
                    return;
                this._playerProxy = proxy;
                this._readPlayerProps();
                this._playerPropsId = proxy.connect('g-properties-changed', () => {
                    this._readPlayerProps();
                    this._onChanged?.(this.busName);
                });
                this._onChanged?.(this.busName);
            },
            null,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START
        );
    }

    _readRootProps() {
        if (!this._rootProxy)
            return;
        this.identity = this._rootProxy.Identity ?? '';
        this.desktopEntry = this._rootProxy.DesktopEntry ?? '';
    }

    _readPlayerProps() {
        if (!this._playerProxy)
            return;

        this.playbackStatus = this._playerProxy.PlaybackStatus || 'Stopped';

        const meta = this._playerProxy.Metadata ?? {};
        const unpack = key => {
            const val = meta[key];
            if (!val)
                return null;
            return val instanceof GLib.Variant ? val.deepUnpack() : val;
        };

        const title = unpack('xesam:title');
        const artists = unpack('xesam:artist');
        const album = unpack('xesam:album');
        const artUrl = unpack('mpris:artUrl');
        const trackId = unpack('mpris:trackid');
        const trackUrl = unpack('xesam:url');

        this.title = typeof title === 'string' ? title : '';
        if (Array.isArray(artists))
            this.artist = artists.filter(Boolean).join(', ');
        else if (typeof artists === 'string')
            this.artist = artists;
        else
            this.artist = '';

        this.album = typeof album === 'string' ? album : '';
        this.artUrl = typeof artUrl === 'string' ? artUrl : '';
        this.trackId = typeof trackId === 'string' ? trackId : '';
        this.trackUrl = typeof trackUrl === 'string' ? trackUrl : '';

        this.canGoPrevious = this._playerProxy.CanGoPrevious ?? true;
        this.canGoNext = this._playerProxy.CanGoNext ?? true;
        const canPlay = this._playerProxy.CanPlay ?? true;
        const canPause = this._playerProxy.CanPause ?? true;
        this.canPlayPause = Boolean(canPlay || canPause);
    }

    get isPlaying() {
        return this.playbackStatus === 'Playing';
    }

    get isSpotify() {
        if (this.busName.toLowerCase().includes('spotify'))
            return true;
        if (normalizeToken(this.identity) === 'spotify')
            return true;
        if (normalizeToken(this.desktopEntry) === 'spotify')
            return true;
        return Boolean(this.spotifyTrackId);
    }

    get spotifyTrackId() {
        const candidates = [this.trackId, this.trackUrl];
        for (const raw of candidates) {
            if (!raw)
                continue;
            // Matches /com/spotify/track/<id>, spotify:track:<id>, or https://open.spotify.com/track/<id>
            const match = raw.match(/(?:\/track\/|spotify:track:)([A-Za-z0-9]{22})\b/);
            if (match)
                return match[1];
        }
        return null;
    }

    matchesApp(app) {
        const appTokens = appIdentifiers(app);
        if (appTokens.size === 0)
            return false;

        const busSuffix = this.busName.slice(MPRIS_PREFIX.length);
        const busHead = busSuffix.split('.')[0];

        const candidates = [
            this.desktopEntry,
            this.identity,
            busSuffix,
            busHead,
        ];

        for (const candidate of candidates) {
            const norm = normalizeToken(candidate);
            if (norm && appTokens.has(norm))
                return true;
        }
        return false;
    }

    playPause() {
        if (this._playerProxy)
            this._playerProxy.PlayPauseRemote?.(() => {});
        else
            this._callRaw('PlayPause');
    }

    previous() {
        if (this._playerProxy)
            this._playerProxy.PreviousRemote?.(() => {});
        else
            this._callRaw('Previous');
    }

    next() {
        if (this._playerProxy)
            this._playerProxy.NextRemote?.(() => {});
        else
            this._callRaw('Next');
    }

    _callRaw(method) {
        Gio.DBus.session.call(
            this.busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            method,
            null,
            null,
            Gio.DBusCallFlags.NO_AUTO_START,
            -1,
            null,
            null
        );
    }

    destroy() {
        this._destroyed = true;
        if (this._rootProxy && this._rootPropsId)
            this._rootProxy.disconnect(this._rootPropsId);
        if (this._playerProxy && this._playerPropsId)
            this._playerProxy.disconnect(this._playerPropsId);
        this._rootPropsId = 0;
        this._playerPropsId = 0;
        this._rootProxy = null;
        this._playerProxy = null;
        this._onChanged = null;
    }
}

export class MprisMonitor {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._players = new Map();
        this._destroyed = false;
        this._nameOwnerSubId = 0;

        this._watchBus();
        this._listExistingNames();
    }

    _watchBus() {
        this._nameOwnerSubId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;

                if (newOwner && !oldOwner) {
                    this._addPlayer(name);
                } else if (!newOwner && oldOwner) {
                    this._removePlayer(name);
                }
            }
        );
    }

    _listExistingNames() {
        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [names] = reply.deepUnpack();
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX))
                            this._addPlayer(name);
                    }
                } catch (e) {
                    console.warn(`[dock-media-preview] Failed to list MPRIS players: ${e.message}`);
                }
            }
        );
    }

    _addPlayer(busName) {
        if (this._players.has(busName))
            return;
        const player = new MprisPlayer(busName, name => {
            this._onChanged?.(name);
        });
        this._players.set(busName, player);
        this._onChanged?.(busName);
    }

    _removePlayer(busName) {
        const player = this._players.get(busName);
        if (!player)
            return;
        player.destroy();
        this._players.delete(busName);
        this._onChanged?.(busName);
    }

    findPlayerForApp(app) {
        if (!app)
            return null;

        let fallback = null;
        for (const player of this._players.values()) {
            if (!player.matchesApp(app))
                continue;
            if (player.isPlaying)
                return player;
            if (!fallback)
                fallback = player;
        }
        return fallback;
    }

    destroy() {
        this._destroyed = true;
        if (this._nameOwnerSubId) {
            Gio.DBus.session.signal_unsubscribe(this._nameOwnerSubId);
            this._nameOwnerSubId = 0;
        }
        for (const player of this._players.values())
            player.destroy();
        this._players.clear();
        this._onChanged = null;
    }
}
