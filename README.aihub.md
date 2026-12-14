# AiHub-T3

AiHub-T3 is a local-first, privacy-focused multi-host build of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). Telemetry, crash/analytics collection, and T3 Connect cloud-relay upsells are stripped so you control every workstation, Linux box, and VPS directly over your own network.

## License Heritage

- Upstream project: `pingdotgg/t3code` (MIT License).
- Ported features (preview pin annotations, provider fallback chains, project usage/throughput attribution, and artifact wall) incorporate MIT-licensed components from `zds-xiaoxin/stardust` (Copyright (c) 2026 OpenSource Xiaoxin), adapted without Stardust branding or telemetry.
- Modifications in AiHub-T3 preserve upstream MIT licensing while removing external telemetry/observability reporting and cloud-relay dependency gates.

## 1. Desktop Usage (macOS & Linux)

### Prebuilt Releases

Download signed/unsigned desktop packages directly from [GitHub Releases](https://github.com/RyderSoul/AiHub-T3/releases):

- **macOS (`arm64` / `x64`)**: `AiHub-T3-<version>-<arch>.dmg` and `.zip` (with in-app self-updater via `latest-mac.yml`).
- **Linux AppImage (`x86_64` / `arm64`)**:
  ```sh
  chmod +x ./AiHub-T3-x86_64.AppImage
  ./AiHub-T3-x86_64.AppImage
  ```
- **Debian / Ubuntu `.deb` (`amd64` / `arm64`)**:
  ```sh
  sudo apt install ./AiHub-T3-<version>-amd64.deb
  ```

Both Linux AppImage and `.deb` installations support AiHub-T3's built-in GitHub release self-updater (`latest-linux.yml` / `latest-linux-arm64.yml` with SHA-256 and SHA-512 verification, atomic AppImage replacement, and non-blocking `pkexec`/`dpkg` `.deb` upgrades).

### Building Locally

Install dependencies and run the desktop app or build local installers:

```sh
vp i
vp run dev:desktop

# macOS (.dmg + .zip)
vp run dist:desktop:dmg

# Linux (.AppImage + .deb, run on Linux with build prerequisites installed)
vp run dist:desktop:linux        # x64
vp run dist:desktop:linux:arm64  # arm64
```

Open **Settings -> Environments** (or use the sidebar host switcher) to view the local workstation backend alongside any number of connected remote hosts.

## 2. Headless Linux / VPS Startup

### Prebuilt Standalone CLI Archive (No Node.js Required)

Install the self-contained Linux (`x64` or `arm64`) `t3` binary + bundled AiHub-T3 web client from GitHub Releases:

```sh
curl -fsSL https://raw.githubusercontent.com/RyderSoul/AiHub-T3/main/scripts/install.sh | sh
```

Then start a headless server or install a background service:

```sh
t3 serve --host 0.0.0.0 --port 3773 --no-browser
# or: t3 service install
```

### From Source

You can also run AiHub-T3 from a source checkout on a headless server, lab machine, or Linux VPS using `scripts/start-headless.sh`:

```sh
./scripts/start-headless.sh --host 0.0.0.0 --port 3773 --base-dir ~/.t3/headless
```

Options:

- `--host <addr>` (default `0.0.0.0`, env `HOST` or `T3CODE_HOST`)
- `--port <port>` (default `3773`, env `PORT` or `T3CODE_PORT`)
- `--base-dir <dir>` / `--data-dir <dir>` (default `~/.t3/headless`, env `T3CODE_HOME`)
- `--build` to force rebuilding `@t3tools/web` and bundling `apps/server` (`node apps/server/scripts/cli.ts build`)
- Extra `t3 serve` flags such as `--tailscale-serve` can follow `--` or be passed directly

On first run, `scripts/start-headless.sh` builds the bundled web client and `apps/server/dist/bin.mjs`, detects LAN and Tailscale addresses, and prints pairing commands before starting `t3 serve --no-browser`.

## 3. Direct Multi-Host Pairing (Tailscale / LAN / Custom HTTPS)

There is no cap on the number of direct remote hosts (`BearerConnectionTarget`) or SSH tunnels (`SshConnectionTarget`), and no T3 Connect account is required:

1. Start a headless host (`./scripts/start-headless.sh`) or mint a pairing link on an existing host:
   ```sh
   node apps/server/dist/bin.mjs auth pairing create --base-dir ~/.t3/headless
   ```
2. On your desktop or web mothership, open **Settings -> Environments -> Add environment**.
3. Choose **Remote link**, enter the Tailscale MagicDNS URL (`https://<host>.<tailnet>.ts.net`), Tailscale IP (`http://100.x.y.z:3773`), LAN IP (`http://192.168.x.y:3773`), or custom reverse-proxy HTTPS URL alongside the pairing code (or paste the full pairing URL).
4. From any host row you can:
   - **Ping / Check** live reachability and round-trip latency (`ms`) against `/.well-known/t3/environment`
   - **Edit host** label, endpoint URL, or re-pair with a fresh token without deleting and recreating the host
   - **Set as active host** or switch anytime from the sidebar host switcher pill

## 4. Bark & Webhook Notifications

AiHub-T3 supports local Bark push and generic Webhook notifications configured under **Settings -> Notifications** for turn-completion/attention events without routing through external SaaS relays.

## 5. Multi-Platform Releases (macOS + Linux + iOS + Android)

Pushing a tag matching `v*-aihub.*` (or manually dispatching **AiHub-T3 Release** in GitHub Actions) builds and publishes:

- macOS Desktop: `.dmg`, `.zip`, `latest-mac.yml`
- Linux Desktop (`x64` & `arm64`): `.AppImage`, `.deb`, `latest-linux.yml`, `latest-linux-arm64.yml`
- Linux Headless CLI (`x64` & `arm64`): `t3-<version>-linux-x64.tar.gz`, `t3-<version>-linux-arm64.tar.gz`
- iOS Mobile: `AiHub-T3-<version>-ios-unsigned.ipa` (default `sideload` profile without extensions for single-cert signing tools like GBox/ESign/AltStore; set `ios_signing_profile=full` for Widgets + Share Extension)
- Android Mobile: `AiHub-T3-<version>-android-arm64-v8a.apk` (optionally signed with persistent `AIHUB_ANDROID_KEYSTORE_*` GitHub Secrets)
- Unified `SHA256SUMS` covering all published binaries and archives

You can also dispatch `.github/workflows/aihub-release.yml` for a single platform (`desktop`, `mobile`, `macos`, `linux`, `linux-x64`, `linux-arm64`, `ios`, `android`) or attach new assets to an existing release version; `scripts/publish-aihub-release.ts publish` merges new entries into the existing `SHA256SUMS` automatically.
