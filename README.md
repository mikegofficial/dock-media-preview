# Dock Media Preview

A minimal GNOME Shell extension for **Dash to Dock** that displays a compact hover card for Spotify and other MPRIS media players — with album art, track title & artist, Previous / Play-Pause / Next controls, and a **Spotify Liked Songs** save/unsave toggle button.

## Screenshots

### Hover Card

| Track Not Saved (`+`) | Track Saved (`✓`) |
| :---: | :---: |
| ![Hover card showing unsaved track](screenshots/hover-card-unsaved.png) | ![Hover card showing liked track](screenshots/hover-card-liked.png) |

### Synced with Spotify

<img src="screenshots/spotify-liked-sync.png" alt="Spotify desktop app showing the synced Liked Song state" width="760">

### Preferences & One-Time Spotify Setup

<img src="screenshots/preferences.png" alt="Dock Media Preview Preferences window" width="480">

## Features

- **Minimal hover card**: Compact media card on dock icon hover (no bulky window screenshot). Click the album art or title to focus and raise the player window.
- **Playback controls**: Previous, Play/Pause, and Next controls via MPRIS D-Bus.
- **Spotify Liked Songs button**:
  - **Plus inside a circle (`+`)**: Track is not yet in your Liked Songs — click to save it.
  - **Green checkmark inside a circle (`✓`)**: Track is already liked — click to remove/uncheck it.
- **Built-in Preferences UI**: Adwaita preferences window (`prefs.js`) with one-click OAuth 2.0 PKCE Spotify sign-in (no Client Secret required).

## Compatibility

- GNOME Shell **48 / 49 / 50 / 51**
- Requires **Dash to Dock** (`dashtodockContainer`)
- Tested with Spotify (Flatpak `com.spotify.Client` and native) and MPRIS players

## Installation

```bash
git clone https://github.com/mikegofficial/dock-media-preview.git
cd dock-media-preview
chmod +x install.sh
./install.sh
```

Then **log out and log back in** (on Wayland, GNOME Shell caches extension modules until the session restarts).

## Spotify Liked Songs Setup (One-Time)

Spotify's Linux desktop app does not expose Liked Songs over MPRIS, so the extension uses the official Spotify Web API (`/v1/me/library` & `/v1/me/library/contains`) via OAuth 2.0 PKCE.

1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and sign in.
2. Click **Create app**, give it a name/description, and select **Web API**.
3. Under **Redirect URIs**, add this exact loopback URI and save:
   ```text
   http://127.0.0.1:8888/callback
   ```
4. Copy the app's **Client ID** from its Settings page.
5. Connect your account using either method:
   - **Preferences UI**: Click the `+` button in the Spotify hover card (or open **Extension Manager → Dock Media Preview → Settings** / run `gnome-extensions prefs dock-media-preview@mikeg.local`), paste your Client ID, and click **Connect Spotify**.
   - **Terminal**:
     ```bash
     ~/.local/share/gnome-shell/extensions/dock-media-preview@mikeg.local/spotify-auth.py --client-id YOUR_CLIENT_ID
     ```
6. Approve the requested scopes (`user-library-read` and `user-library-modify`) in your browser.

Credentials and refresh tokens are stored locally in `~/.config/dock-media-preview/spotify-auth.json` with `0600` permissions and refreshed automatically.

## Helper CLI Commands

```bash
# Check Spotify connection status
~/.local/share/gnome-shell/extensions/dock-media-preview@mikeg.local/spotify-auth.py --check

# Disconnect Spotify (removes stored tokens)
~/.local/share/gnome-shell/extensions/dock-media-preview@mikeg.local/spotify-auth.py --logout
```

---

Made with ❤️ using Gemini Neon High in Antigravity CLI
