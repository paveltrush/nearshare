# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```

You can also install [eslint-plugin-react-x](https://npmx.dev/package/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://npmx.dev/package/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```

# NearShare PWA

NearShare is configured as an installable Progressive Web App. The PWA assets live in `public/`:

- `manifest.webmanifest` — app identity, display mode, icons, and Android Web Share Target registration.
- `sw.js` — app-shell caching and incoming Share Target request handling.
- `pwa-192x192.png`, `pwa-512x512.png`, `pwa-maskable-512x512.png` — install icons.
- `apple-touch-icon.png` and favicon files — browser and iOS home-screen icons.

## Android Share menu

After deploying the app over HTTPS:

1. Open `https://near-share.com` in Chrome on Android.
2. Install NearShare using Chrome's **Install app** / **Add to Home screen** option.
3. Open the installed app once so its service worker can activate.
4. From another app, choose **Share** and select NearShare.
5. NearShare stages the shared files/text. The user still enters a receiver's six-digit code and presses **Send**; sharing never transmits automatically.

The Web Share Target API is supported by compatible Android browsers, notably Chrome. iOS supports installing the PWA and its home-screen icon, but iOS does not currently expose equivalent Web Share Target support to installed web apps. Receiving items from the native iOS Share sheet would require a native iOS Share Extension.

## TURN relay fallback

WebRTC tries routes in this order and only relays when nothing better works:

1. Direct (host / STUN)
2. TURN over UDP (port 3478)
3. TURN over TCP (port 3478)
4. TURN over TLS (port 5349)

The signaling server issues each paired device temporary TURN credentials (valid for 6 hours). The shared secret never reaches the browser.

### Droplet setup (Ubuntu)

1. Add a DNS `A` record `turn.near-share.com` pointing straight at the droplet (no HTTP proxy/CDN in front of it).
2. Install coturn and get a certificate:

   ```bash
   sudo apt install coturn certbot python3-certbot-nginx
   sudo certbot certonly --nginx -d turn.near-share.com
   ```

3. coturn cannot read `/etc/letsencrypt`, so create `/etc/letsencrypt/renewal-hooks/deploy/coturn.sh`, make it executable and run it once:

   ```bash
   #!/bin/sh
   set -e
   install -d -o turnserver -g turnserver -m 750 /etc/coturn/certs
   install -o turnserver -g turnserver -m 640 /etc/letsencrypt/live/turn.near-share.com/fullchain.pem /etc/coturn/certs/fullchain.pem
   install -o turnserver -g turnserver -m 640 /etc/letsencrypt/live/turn.near-share.com/privkey.pem /etc/coturn/certs/privkey.pem
   systemctl restart coturn
   ```

4. Copy [turnserver.conf.example](turnserver.conf.example) to `/etc/turnserver.conf`, set `static-auth-secret`, set `TURNSERVER_ENABLED=1` in `/etc/default/coturn` if present, then run `sudo systemctl enable coturn` and `sudo systemctl restart coturn`.
5. Open the ports in `ufw` and in the DigitalOcean Cloud Firewall, if used: `3478/udp`, `3478/tcp`, `5349/tcp`, `49152:65535/udp`.
6. Give the signaling server these environment variables and restart it:

   ```bash
   TURN_HOST=turn.near-share.com
   TURN_SECRET=<same value as static-auth-secret>
   # TURN_TLS_PORT=5349
   ```

   Then rebuild and redeploy the frontend.

To test, build with `VITE_FORCE_RELAY=true`, pair two devices and confirm they show **Relay connection ready**. Do not deploy that build.

Some very strict networks allow only port 443. Nginx already uses it on this droplet, so supporting them needs a second IP or droplet running coturn with `tls-listening-port=443`, plus `TURN_TLS_PORT=443`. Binding a port below 1024 also requires granting coturn `CAP_NET_BIND_SERVICE`.

Relayed transfers consume the droplet's bandwidth.

## Build and deploy

Build on the development computer (recommended for the small DigitalOcean Droplet):

```powershell
npm.cmd ci
npm.cmd run build
```

Deploy the contents of `dist/` to `/var/www/nearshare/dist/`, preserving the files at the root of that directory. The existing Nginx `/ws` reverse proxy does not need to change. The service worker is served from `/sw.js` at the site root, which is required for it to control the whole app.

After deployment, open the site in Chrome and allow the service worker to update. If an already-installed Android PWA does not show the Share target after the manifest updates, uninstall and reinstall NearShare, then open it once before testing the Share menu.
