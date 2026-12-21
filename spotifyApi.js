import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const CACHE_TTL_MS = 30_000;
const TOKEN_REFRESH_MARGIN_SEC = 60;

export function getAuthFilePath() {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'dock-media-preview',
        'spotify-auth.json',
    ]);
}

function decodeBytes(bytes) {
    if (!bytes)
        return '';
    const data = bytes.get_data();
    if (!data || data.length === 0)
        return '';
    return new TextDecoder('utf-8').decode(data);
}

export class SpotifyApi {
    constructor({onAuthChanged} = {}) {
        this._onAuthChanged = onAuthChanged ?? null;
        this._destroyed = false;
        this._soupSession = new Soup.Session({timeout: 10});

        this._auth = null;
        this._refreshPromise = null;
        this._savedCache = new Map(); // trackId -> {saved: boolean, ts: number}
        this._inFlightChecks = new Map(); // trackId -> Promise<boolean>

        this._authFile = Gio.File.new_for_path(getAuthFilePath());
        this._fileMonitor = null;
        this._reloadTimeoutId = 0;

        this._loadAuth();
        this._watchAuthFile();
    }

    get isConfigured() {
        return Boolean(
            this._auth?.client_id &&
            (this._auth?.refresh_token || this._auth?.access_token)
        );
    }

    get displayName() {
        return this._auth?.display_name ?? '';
    }

    getCachedSaved(trackId) {
        if (!trackId)
            return null;
        const entry = this._savedCache.get(trackId);
        if (!entry)
            return null;
        if (Date.now() - entry.ts > CACHE_TTL_MS)
            return null;
        return entry.saved;
    }

    _setCachedSaved(trackId, saved) {
        if (!trackId)
            return;
        if (this._savedCache.size > 64) {
            const oldestKey = this._savedCache.keys().next().value;
            this._savedCache.delete(oldestKey);
        }
        this._savedCache.set(trackId, {saved: Boolean(saved), ts: Date.now()});
    }

    _watchAuthFile() {
        try {
            const parent = this._authFile.get_parent();
            if (parent && !parent.query_exists(null))
                GLib.mkdir_with_parents(parent.get_path(), 0o700);

            this._fileMonitor = this._authFile.monitor_file(
                Gio.FileMonitorFlags.NONE,
                null
            );
            this._fileMonitor.connect('changed', (_mon, _file, _other, eventType) => {
                if (this._destroyed)
                    return;
                if (
                    eventType === Gio.FileMonitorEvent.CHANGED ||
                    eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.DELETED ||
                    eventType === Gio.FileMonitorEvent.MOVED_IN
                ) {
                    this._scheduleAuthReload();
                }
            });
        } catch (e) {
            console.warn(`[dock-media-preview] Could not watch Spotify auth file: ${e.message}`);
        }
    }

    _scheduleAuthReload() {
        if (this._reloadTimeoutId)
            GLib.source_remove(this._reloadTimeoutId);
        this._reloadTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._reloadTimeoutId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const prevConfigured = this.isConfigured;
            const prevToken = this._auth?.refresh_token ?? '';
            this._loadAuth();
            if (prevConfigured !== this.isConfigured || prevToken !== (this._auth?.refresh_token ?? '')) {
                this._savedCache.clear();
                this._onAuthChanged?.();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadAuth() {
        try {
            if (!this._authFile.query_exists(null)) {
                this._auth = null;
                return;
            }
            const [ok, contents] = this._authFile.load_contents(null);
            if (!ok) {
                this._auth = null;
                return;
            }
            const text = new TextDecoder('utf-8').decode(contents);
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object')
                this._auth = parsed;
            else
                this._auth = null;
        } catch (e) {
            console.warn(`[dock-media-preview] Failed to read Spotify auth file: ${e.message}`);
            this._auth = null;
        }
    }

    _saveAuth() {
        if (!this._auth)
            return;
        try {
            const path = this._authFile.get_path();
            const dir = GLib.path_get_dirname(path);
            GLib.mkdir_with_parents(dir, 0o700);
            const json = JSON.stringify(this._auth, null, 2) + '\n';
            GLib.file_set_contents_full(
                path,
                json,
                GLib.FileSetContentsFlags.CONSISTENT,
                0o600
            );
        } catch (e) {
            console.warn(`[dock-media-preview] Failed to persist refreshed Spotify token: ${e.message}`);
        }
    }

    async checkSaved(trackId, {force = false} = {}) {
        if (!trackId)
            return null;
        if (!this.isConfigured)
            throw new Error('NOT_CONFIGURED');

        if (!force) {
            const cached = this.getCachedSaved(trackId);
            if (cached !== null)
                return cached;
        }

        if (this._inFlightChecks.has(trackId))
            return this._inFlightChecks.get(trackId);

        const promise = this._doCheckSaved(trackId).finally(() => {
            this._inFlightChecks.delete(trackId);
        });
        this._inFlightChecks.set(trackId, promise);
        return promise;
    }

    async _doCheckSaved(trackId) {
        const uri = encodeURIComponent(`spotify:track:${trackId}`);
        let res = await this._apiRequest('GET', `/me/library/contains?uris=${uri}`);

        if (res.status === 404 || res.status === 405 || res.status === 410) {
            const id = encodeURIComponent(trackId);
            res = await this._apiRequest('GET', `/me/tracks/contains?ids=${id}`);
        }

        if (res.status < 200 || res.status >= 300)
            throw new Error(`Spotify API error (${res.status})`);

        const parsed = JSON.parse(res.body);
        if (!Array.isArray(parsed) || typeof parsed[0] !== 'boolean')
            throw new Error('Unexpected Spotify contains response');

        this._setCachedSaved(trackId, parsed[0]);
        return parsed[0];
    }

    async setSaved(trackId, saved) {
        if (!trackId)
            throw new Error('NO_TRACK_ID');
        if (!this.isConfigured)
            throw new Error('NOT_CONFIGURED');

        const method = saved ? 'PUT' : 'DELETE';
        const uri = encodeURIComponent(`spotify:track:${trackId}`);
        let res = await this._apiRequest(method, `/me/library?uris=${uri}`);

        if (res.status === 404 || res.status === 405 || res.status === 410) {
            const id = encodeURIComponent(trackId);
            res = await this._apiRequest(method, `/me/tracks?ids=${id}`);
        }

        if (res.status < 200 || res.status >= 300)
            throw new Error(`Spotify API error (${res.status})`);

        this._setCachedSaved(trackId, saved);
        return saved;
    }

    async _apiRequest(method, pathAndQuery, allowRetry = true) {
        const token = await this._getValidAccessToken();
        const url = `${SPOTIFY_API_BASE}${pathAndQuery}`;
        const res = await this._sendHttp(method, url, {
            Authorization: `Bearer ${token}`,
        });

        if (res.status === 401 && allowRetry && this._auth?.refresh_token) {
            await this._refreshAccessToken();
            return this._apiRequest(method, pathAndQuery, false);
        }

        return res;
    }

    async _getValidAccessToken() {
        if (!this._auth)
            this._loadAuth();
        if (!this.isConfigured)
            throw new Error('NOT_CONFIGURED');

        const nowSec = Math.floor(Date.now() / 1000);
        const expiresAt = Number(this._auth.expires_at ?? 0);
        if (this._auth.access_token && expiresAt > nowSec + TOKEN_REFRESH_MARGIN_SEC)
            return this._auth.access_token;

        if (!this._auth.refresh_token) {
            if (this._auth.access_token)
                return this._auth.access_token;
            throw new Error('AUTH_EXPIRED');
        }

        return this._refreshAccessToken();
    }

    async _refreshAccessToken() {
        if (this._refreshPromise)
            return this._refreshPromise;

        this._refreshPromise = (async () => {
            const clientId = this._auth?.client_id;
            const refreshToken = this._auth?.refresh_token;
            if (!clientId || !refreshToken)
                throw new Error('AUTH_EXPIRED');

            const form = [
                `grant_type=refresh_token`,
                `refresh_token=${encodeURIComponent(refreshToken)}`,
                `client_id=${encodeURIComponent(clientId)}`,
            ].join('&');

            const res = await this._sendHttp(
                'POST',
                SPOTIFY_TOKEN_URL,
                {},
                'application/x-www-form-urlencoded',
                form
            );

            if (res.status < 200 || res.status >= 300) {
                console.warn(`[dock-media-preview] Spotify token refresh failed (${res.status}): ${res.body}`);
                throw new Error('AUTH_EXPIRED');
            }

            const data = JSON.parse(res.body);
            if (!data.access_token)
                throw new Error('AUTH_EXPIRED');

            this._auth = {
                ...this._auth,
                access_token: data.access_token,
                refresh_token: data.refresh_token || refreshToken,
                expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in ?? 3600),
                scope: data.scope || this._auth.scope || '',
            };
            this._saveAuth();
            return this._auth.access_token;
        })().finally(() => {
            this._refreshPromise = null;
        });

        return this._refreshPromise;
    }

    _sendHttp(method, url, headers = {}, contentType = null, bodyString = null) {
        return new Promise((resolve, reject) => {
            if (this._destroyed || !this._soupSession) {
                reject(new Error('DESTROYED'));
                return;
            }

            const msg = Soup.Message.new(method, url);
            if (!msg) {
                reject(new Error('Invalid URL'));
                return;
            }

            for (const [k, v] of Object.entries(headers))
                msg.request_headers.append(k, v);

            if (bodyString !== null) {
                const encoded = new TextEncoder().encode(bodyString);
                msg.set_request_body_from_bytes(
                    contentType ?? 'application/octet-stream',
                    GLib.Bytes.new(encoded)
                );
            } else if (method === 'PUT') {
                // Ensure Content-Length: 0 is sent on bodyless PUT requests
                msg.set_request_body_from_bytes(
                    'application/json',
                    GLib.Bytes.new(new Uint8Array(0))
                );
            }

            this._soupSession.send_and_read_async(
                msg,
                GLib.PRIORITY_DEFAULT,
                null,
                (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        resolve({
                            status: msg.status_code,
                            body: decodeBytes(bytes),
                        });
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._reloadTimeoutId) {
            GLib.source_remove(this._reloadTimeoutId);
            this._reloadTimeoutId = 0;
        }
        if (this._fileMonitor) {
            try {
                this._fileMonitor.cancel();
            } catch {
                // Ignore
            }
            this._fileMonitor = null;
        }
        this._soupSession?.abort();
        this._soupSession = null;
        this._savedCache.clear();
        this._inFlightChecks.clear();
        this._onAuthChanged = null;
    }
}
