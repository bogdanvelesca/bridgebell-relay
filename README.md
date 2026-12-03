# Bridgebell Relay (`bridgebell-relay`)

A tiny, zero-knowledge end-to-end encrypted WebSocket relay for [Bridgebell](https://bridgebell.app), designed to run on your own free Cloudflare Workers account.

## Why self-host a relay?

Bridgebell connects your iPhone directly to your Mac on home Wi-Fi (Bonjour) and over your own Tailscale tailnet. When you are away from home without Tailscale, this relay bridges encrypted WebSocket frames between your Mac and iPhone so terminals update live in under a second.

* **Zero knowledge**: The relay only forwards opaque binary frames (`<= 256 KiB`). All handshake authentication (P-256 SIGMA) and frame encryption (ephemeral ECDH + HKDF + AES-GCM) happen end-to-end between your paired Mac and iPhone. The relay never holds any pairing key or decryption key.
* **Hibernates at idle**: Uses Cloudflare Durable Objects WebSocket Hibernation so a waiting Mac consumes near-zero duration billing.
* **Token-gated**: Every connection must present your `RELAY_TOKEN` bearer secret before waking a Durable Object, so scanners cannot burn your free-tier quota.

## Deploy in one command

Requires a free [Cloudflare](https://dash.cloudflare.com/) account and Node.js 20+.

```sh
git clone https://github.com/bogdanvelesca/bridgebell-relay.git
cd bridgebell-relay

# 1. Generate a strong random token and save it as a Worker secret
TOKEN="$(openssl rand -hex 32)"
echo "Your Bridgebell Relay Token: $TOKEN"
printf "%s" "$TOKEN" | npx wrangler secret put RELAY_TOKEN

# 2. Deploy the Worker + Durable Object
npx wrangler deploy
```

Wrangler prints your relay URL, e.g. `https://bridgebell-relay.<your-subdomain>.workers.dev`.

### Connect Bridgebell

1. Open **Bridgebell** on your Mac → **Settings › Phone › Live relay**.
2. Paste your **Relay URL** and **Relay Token**, then click **Save**.
3. Bridgebell seals and signs the relay address in your private iCloud `MastheadLiveEndpoints` record so your paired iPhone automatically uses it whenever LAN and Tailscale are unavailable.

## Verify locally

```sh
npm test
```

## Protocol endpoints

* `GET /health` → `200 OK` (`{"ok":true,"service":"bridgebell-relay","version":1}`)
* `GET /v1/room/<64-hex-room-id>?role=mac|phone`
  * Header: `Authorization: Bearer <RELAY_TOKEN>`
  * Header: `Upgrade: websocket`
  * Room ID is `hex(SHA-256("HELM-RELAY-ROOM-v1:" + macID))`.

## Security

See [SECURITY.md](SECURITY.md).

## License

MIT — see [LICENSE](LICENSE).
