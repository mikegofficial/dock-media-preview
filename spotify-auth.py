#!/usr/bin/env python3
"""Spotify OAuth 2.0 PKCE helper for Dock Media Preview GNOME Shell extension."""

import argparse
import base64
import hashlib
import html
import http.server
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

SCOPES = "user-library-read user-library-modify"
AUTH_URL = "https://accounts.spotify.com/authorize"
TOKEN_URL = "https://accounts.spotify.com/api/token"
ME_URL = "https://api.spotify.com/v1/me"
DEFAULT_PORT = 8888


def get_auth_path() -> str:
    config_home = os.environ.get("XDG_CONFIG_HOME") or os.path.join(
        os.path.expanduser("~"), ".config"
    )
    return os.path.join(config_home, "dock-media-preview", "spotify-auth.json")


def load_auth() -> dict:
    path = get_auth_path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_auth(data: dict) -> None:
    path = get_auth_path()
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}"
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def make_pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)[:96]
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def open_browser(url: str) -> None:
    if shutil.which("xdg-open"):
        try:
            subprocess.Popen(
                ["xdg-open", url],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return
        except Exception:
            pass
    webbrowser.open(url)


def exchange_code(
    client_id: str, code: str, redirect_uri: str, code_verifier: str
) -> dict:
    payload = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "code_verifier": code_verifier,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        TOKEN_URL,
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Token exchange failed ({err.code}): {body}") from err


def fetch_display_name(access_token: str) -> str:
    req = urllib.request.Request(
        ME_URL,
        headers={"Authorization": f"Bearer {access_token}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            profile = json.loads(resp.read().decode("utf-8"))
            return str(profile.get("display_name") or profile.get("id") or "")
    except Exception:
        return ""


def render_html(title: str, message: str, ok: bool) -> bytes:
    accent = "#1ed760" if ok else "#e05252"
    doc = f"""<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>{html.escape(title)}</title>
<style>
  body {{
    font-family: system-ui, -apple-system, sans-serif;
    background: #181818;
    color: #f2f2f2;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100vh;
    margin: 0;
  }}
  .card {{
    background: #242424;
    border-radius: 14px;
    padding: 28px 32px;
    max-width: 420px;
    text-align: center;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }}
  h1 {{ margin: 0 0 10px 0; font-size: 20px; color: {accent}; }}
  p {{ margin: 0; font-size: 14px; opacity: 0.85; line-height: 1.5; }}
</style>
</head>
<body>
  <div class="card">
    <h1>{html.escape(title)}</h1>
    <p>{html.escape(message)}</p>
  </div>
</body>
</html>"""
    return doc.encode("utf-8")


class ReusableHTTPServer(http.server.HTTPServer):
    allow_reuse_address = True


def run_login(client_id: str, port: int, timeout_sec: int) -> int:
    redirect_uri = f"http://127.0.0.1:{port}/callback"
    verifier, challenge = make_pkce_pair()
    expected_state = secrets.token_urlsafe(24)

    result: dict[str, str | None] = {"code": None, "error": None}

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/callback":
                self.send_response(404)
                self.end_headers()
                return

            params = urllib.parse.parse_qs(parsed.query)
            state = (params.get("state") or [""])[0]
            error = (params.get("error") or [""])[0]
            code = (params.get("code") or [""])[0]

            if error:
                result["error"] = f"Spotify authorization error: {error}"
                body = render_html(
                    "Authorization Cancelled",
                    f"Spotify returned an error: {error}. You can close this tab.",
                    ok=False,
                )
                status = 400
            elif state != expected_state:
                result["error"] = "OAuth state mismatch."
                body = render_html(
                    "State Mismatch",
                    "Security check failed. Please try connecting again.",
                    ok=False,
                )
                status = 400
            elif not code:
                result["error"] = "Missing authorization code."
                body = render_html(
                    "Missing Code",
                    "Spotify did not return an authorization code.",
                    ok=False,
                )
                status = 400
            else:
                result["code"] = code
                body = render_html(
                    "Spotify Connected",
                    "Dock Media Preview is now linked to your Liked Songs. You can close this tab.",
                    ok=True,
                )
                status = 200

            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    try:
        server = ReusableHTTPServer(("127.0.0.1", port), CallbackHandler)
    except OSError as err:
        print(
            f"Could not listen on 127.0.0.1:{port}: {err}",
            file=sys.stderr,
        )
        return 1

    server.timeout = 1.0

    query = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "scope": SCOPES,
            "state": expected_state,
            "code_challenge_method": "S256",
            "code_challenge": challenge,
        }
    )
    authorize_url = f"{AUTH_URL}?{query}"

    print(f"Opening Spotify login in your browser...\n{authorize_url}", flush=True)
    open_browser(authorize_url)

    deadline = time.monotonic() + timeout_sec
    try:
        while time.monotonic() < deadline and result["code"] is None and result["error"] is None:
            server.handle_request()
    finally:
        server.server_close()

    if result["error"]:
        print(result["error"], file=sys.stderr)
        return 1
    if not result["code"]:
        print("Timed out waiting for Spotify browser login.", file=sys.stderr)
        return 1

    try:
        token_data = exchange_code(client_id, result["code"], redirect_uri, verifier)
    except Exception as err:
        print(str(err), file=sys.stderr)
        return 1

    access_token = token_data.get("access_token")
    if not access_token:
        print("Spotify did not return an access token.", file=sys.stderr)
        return 1

    display_name = fetch_display_name(access_token)
    auth_record = {
        "client_id": client_id,
        "access_token": access_token,
        "refresh_token": token_data.get("refresh_token", ""),
        "expires_at": int(time.time()) + int(token_data.get("expires_in", 3600)),
        "scope": token_data.get("scope", SCOPES),
        "display_name": display_name,
    }
    save_auth(auth_record)
    label = f" as {display_name}" if display_name else ""
    print(f"Connected to Spotify{label}. Saved credentials to {get_auth_path()}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Connect Spotify Liked Songs for Dock Media Preview."
    )
    parser.add_argument("--client-id", help="Spotify Developer App Client ID")
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Loopback callback port (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=180,
        help="Seconds to wait for browser authorization (default: 180)",
    )
    parser.add_argument(
        "--logout",
        action="store_true",
        help="Remove saved Spotify tokens (keeps Client ID if present)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Print current Spotify connection status",
    )
    args = parser.parse_args()

    existing = load_auth()

    if args.check:
        if existing.get("client_id") and (
            existing.get("refresh_token") or existing.get("access_token")
        ):
            name = existing.get("display_name") or "Spotify account"
            print(f"Connected ({name})")
            return 0
        print("Not connected")
        return 1

    if args.logout:
        client_id = existing.get("client_id", "")
        if client_id:
            save_auth({"client_id": client_id})
        elif os.path.exists(get_auth_path()):
            os.unlink(get_auth_path())
        print("Disconnected Spotify.")
        return 0

    client_id = (args.client_id or existing.get("client_id") or "").strip()
    if not client_id:
        print(
            "Missing Spotify Client ID. Pass --client-id <YOUR_CLIENT_ID>.",
            file=sys.stderr,
        )
        return 2

    return run_login(client_id, args.port, args.timeout)


if __name__ == "__main__":
    sys.exit(main())
