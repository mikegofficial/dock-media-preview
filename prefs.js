import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const REDIRECT_URI = 'http://127.0.0.1:8888/callback';
const DASHBOARD_URL = 'https://developer.spotify.com/dashboard';

function getAuthPath() {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'dock-media-preview',
        'spotify-auth.json',
    ]);
}

function readAuthFile() {
    try {
        const file = Gio.File.new_for_path(getAuthPath());
        if (!file.query_exists(null))
            return {};
        const [ok, contents] = file.load_contents(null);
        if (!ok)
            return {};
        const parsed = JSON.parse(new TextDecoder('utf-8').decode(contents));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function writeAuthFile(data) {
    const path = getAuthPath();
    const dir = GLib.path_get_dirname(path);
    GLib.mkdir_with_parents(dir, 0o700);
    const json = JSON.stringify(data, null, 2) + '\n';
    GLib.file_set_contents_full(
        path,
        json,
        GLib.FileSetContentsFlags.CONSISTENT,
        0o600
    );
}

export default class DockMediaPreviewPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(540, 520);

        let activeProc = null;

        const page = new Adw.PreferencesPage({
            title: 'Spotify',
            icon_name: 'audio-x-generic-symbolic',
        });
        window.add(page);

        // Connection group
        const connGroup = new Adw.PreferencesGroup({
            title: 'Spotify Liked Songs',
            description: 'Connect your Spotify account to check and save or unsave tracks directly from the dock preview.',
        });
        page.add(connGroup);

        const statusRow = new Adw.ActionRow({
            title: 'Status',
            subtitle: 'Not connected',
        });
        const statusIcon = new Gtk.Image({
            icon_name: 'dialog-information-symbolic',
            valign: Gtk.Align.CENTER,
        });
        statusRow.add_prefix(statusIcon);
        connGroup.add(statusRow);

        const clientIdRow = new Adw.EntryRow({
            title: 'Spotify Client ID',
            show_apply_button: false,
        });
        connGroup.add(clientIdRow);

        const actionsRow = new Adw.ActionRow({
            title: 'Account Authorization',
            subtitle: 'Opens Spotify in your browser using OAuth PKCE',
        });

        const btnBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });

        const disconnectBtn = new Gtk.Button({
            label: 'Disconnect',
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        disconnectBtn.add_css_class('destructive-action');

        const connectBtn = new Gtk.Button({
            label: 'Connect Spotify',
            valign: Gtk.Align.CENTER,
        });
        connectBtn.add_css_class('suggested-action');

        btnBox.append(disconnectBtn);
        btnBox.append(connectBtn);
        actionsRow.add_suffix(btnBox);
        connGroup.add(actionsRow);

        const showToast = text => {
            window.add_toast(new Adw.Toast({title: text, timeout: 4}));
        };

        const refreshUi = () => {
            const auth = readAuthFile();
            if (auth.client_id && !clientIdRow.text)
                clientIdRow.text = auth.client_id;

            const connected = Boolean(
                auth.client_id && (auth.refresh_token || auth.access_token)
            );

            if (connected) {
                const name = auth.display_name
                    ? `Connected as ${auth.display_name}`
                    : 'Connected to Spotify';
                statusRow.subtitle = name;
                statusIcon.icon_name = 'emblem-ok-symbolic';
                connectBtn.label = 'Reconnect';
                disconnectBtn.visible = true;
            } else {
                statusRow.subtitle = 'Not connected';
                statusIcon.icon_name = 'dialog-information-symbolic';
                connectBtn.label = 'Connect Spotify';
                disconnectBtn.visible = false;
            }
        };

        connectBtn.connect('clicked', () => {
            const clientId = clientIdRow.text.trim();
            if (!clientId) {
                showToast('Enter your Spotify Client ID first.');
                return;
            }

            // Persist the Client ID right away
            const existing = readAuthFile();
            try {
                writeAuthFile({...existing, client_id: clientId});
            } catch (e) {
                showToast(`Failed to save Client ID: ${e.message}`);
                return;
            }

            if (activeProc) {
                try {
                    activeProc.force_exit();
                } catch {
                    // Ignore
                }
                activeProc = null;
            }

            const helperPath = GLib.build_filenamev([this.path, 'spotify-auth.py']);
            connectBtn.sensitive = false;
            disconnectBtn.sensitive = false;
            statusRow.subtitle = 'Waiting for Spotify login in your browser…';

            try {
                activeProc = Gio.Subprocess.new(
                    ['python3', helperPath, '--client-id', clientId],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (e) {
                connectBtn.sensitive = true;
                disconnectBtn.sensitive = true;
                refreshUi();
                showToast(`Failed to launch auth helper: ${e.message}`);
                return;
            }

            activeProc.communicate_utf8_async(null, null, (proc, res) => {
                let ok = false;
                let stderrText = '';
                try {
                    const [, , stderr] = proc.communicate_utf8_finish(res);
                    ok = proc.get_successful();
                    stderrText = (stderr || '').trim();
                } catch (e) {
                    stderrText = e.message;
                }

                if (activeProc === proc)
                    activeProc = null;

                connectBtn.sensitive = true;
                disconnectBtn.sensitive = true;
                refreshUi();

                if (ok) {
                    showToast('Spotify connected! You can now save songs from the dock preview.');
                } else {
                    const firstLine = stderrText.split('\n')[0] || 'Authorization did not complete.';
                    showToast(firstLine);
                }
            });
        });

        disconnectBtn.connect('clicked', () => {
            const existing = readAuthFile();
            try {
                const clientId = (clientIdRow.text || existing.client_id || '').trim();
                if (clientId)
                    writeAuthFile({client_id: clientId});
                else
                    Gio.File.new_for_path(getAuthPath()).delete(null);
            } catch {
                // Ignore
            }
            refreshUi();
            showToast('Disconnected Spotify.');
        });

        window.connect('close-request', () => {
            if (activeProc) {
                try {
                    activeProc.force_exit();
                } catch {
                    // Ignore
                }
                activeProc = null;
            }
            return false;
        });

        // Setup guide group
        const setupGroup = new Adw.PreferencesGroup({
            title: 'One-Time Setup',
            description: 'Create a free personal Spotify Web API app in about 30 seconds:',
        });
        page.add(setupGroup);

        const step1Row = new Adw.ActionRow({
            title: '1. Create an app in the Spotify Developer Dashboard',
            subtitle: 'Select "Web API" when asked which APIs you plan to use.',
        });
        const openDashBtn = new Gtk.Button({
            label: 'Open Dashboard',
            valign: Gtk.Align.CENTER,
        });
        openDashBtn.connect('clicked', () => {
            const launcher = new Gtk.UriLauncher({uri: DASHBOARD_URL});
            launcher.launch(window, null, () => {});
        });
        step1Row.add_suffix(openDashBtn);
        setupGroup.add(step1Row);

        const step2Row = new Adw.ActionRow({
            title: '2. Add this Redirect URI in your app settings',
            subtitle: REDIRECT_URI,
        });
        const copyUriBtn = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: 'Copy Redirect URI',
            valign: Gtk.Align.CENTER,
        });
        copyUriBtn.connect('clicked', () => {
            const display = Gdk.Display.get_default();
            display?.get_clipboard()?.set(REDIRECT_URI);
            showToast('Copied Redirect URI to clipboard.');
        });
        step2Row.add_suffix(copyUriBtn);
        setupGroup.add(step2Row);

        const step3Row = new Adw.ActionRow({
            title: '3. Copy the Client ID and click Connect Spotify',
            subtitle: 'No Client Secret is needed (uses OAuth 2.0 PKCE).',
        });
        setupGroup.add(step3Row);

        refreshUi();
    }
}
