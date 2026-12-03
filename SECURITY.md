# Security Policy — Bridgebell Relay

## Threat model

The Bridgebell Relay is intentionally **untrusted** by both Bridgebell for Mac and Bridgebell for iPhone:

1. **Confidentiality & integrity**: Every application frame is encrypted and authenticated end-to-end using ephemeral P-256 ECDH + HKDF-SHA256 + per-direction AES-256-GCM with monotonic 64-bit counters. Even a compromised relay cannot read, modify, reorder, or replay frames.
2. **Mutual authentication**: Both Mac and iPhone prove possession of their long-term pairing keys during the SIGMA-style handshake (`HELM-LIVE-HELLO-v1` / `HELM-LIVE-ACCEPT-v1` / `confirm`). A relay cannot impersonate either device.
3. **Metadata minimization**: Room identifiers are `SHA-256("HELM-RELAY-ROOM-v1:" + macID)`. The relay logs no payloads and stores no persistent data.
4. **Quota protection**: `Authorization: Bearer <RELAY_TOKEN>` is verified in constant time in the Worker before routing to a Durable Object. Rotate `RELAY_TOKEN` anytime via `npx wrangler secret put RELAY_TOKEN`.

## Reporting a vulnerability

Please report security issues privately by emailing security@bridgebell.app or opening a GitHub Security Advisory. Do not open a public issue for unpatched security flaws.
