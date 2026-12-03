# Contributing to Bridgebell

Contributions, bug reports, adapter improvements, and protocol reviews are welcome!

## Principles

1. **Zero operator servers & zero telemetry**: Never add analytics, crash SDKs, or remote services that receive user data.
2. **Preserve cryptographic boundaries**: Every phone-to-Mac action must remain signed, verified against `PhonePowersStore`, nonce-checked, and audit-logged. Ordinary question answers never grant tool permissions.
3. **Verify before opening a PR**: Run the relevant verification scripts in `scripts/` and `swift build` (plus `cd relay && npm test` for relay changes).

## Running checks locally

```sh
# Build Core, Mac app, and CLI/MCP bridge
swift build

# Run core protocol & security checks
for script in \
  scripts/verify-live-channel.swift \
  scripts/verify-phone-trust.swift \
  scripts/verify-phone-powers.swift \
  scripts/verify-audit-log.swift \
  scripts/verify-session-reach.swift; do
  out="$(mktemp -d)"
  cp "$script" "$out/main.swift"
  xcrun swiftc -module-name VoiceNotifyCore -swift-version 5 \
    -sdk "$(xcrun --sdk macosx --show-sdk-path)" -target arm64-apple-macos14.0 \
    Sources/VoiceNotifyCore/*.swift "$out/main.swift" -o "$out/check"
  "$out/check"
  rm -rf "$out"
done

# Run relay tests
cd relay && npm test
```

## Pull requests

* Keep PRs focused on one coherent change.
* Include or update a verification check in `scripts/` or `relay/test/` for new behavior.
* Never commit personal paths, Apple Team IDs, signing identities, or local tokens.
