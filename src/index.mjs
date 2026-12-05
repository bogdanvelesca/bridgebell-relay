// BridgeBell E2E Relay — Cloudflare Worker + Durable Object
// Passes opaque binary WebSocket frames between a paired Mac and iPhone.
// Never decrypts, inspects, or logs frame contents.

const MAX_FRAME_BYTES = 256 * 1024 + 64; // LiveProtocol.maximumFrameBytes + GCM tag + headroom
const MAX_SOCKETS_PER_ROOM = 8;
const ROOM_ID_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Constant-time string comparison for bearer token verification.
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "bridgebell-relay", version: 1 });
    }

    const match = url.pathname.match(/^\/v1\/room\/([a-f0-9]+)$/);
    if (!match) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const configuredToken = env.RELAY_TOKEN;
    if (!configuredToken || configuredToken.length < 16) {
      return jsonResponse({ error: "Relay token is not configured" }, 503);
    }

    const authHeader = request.headers.get("authorization") || "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!constantTimeEqual(providedToken, configuredToken)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const roomId = match[1];
    if (!ROOM_ID_PATTERN.test(roomId)) {
      return jsonResponse({ error: "Invalid room id" }, 400);
    }

    const role = url.searchParams.get("role");
    if (role !== "mac" && role !== "phone") {
      return jsonResponse({ error: "Invalid role; expected mac or phone" }, 400);
    }

    const upgrade = request.headers.get("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "WebSocket upgrade required" }, 426);
    }

    const id = env.ROOMS.idFromName(roomId);
    const stub = env.ROOMS.get(id);
    return stub.fetch(request);
  },
};

export class HelmRelayRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    if (typeof this.ctx.setWebSocketAutoResponse === "function" && typeof WebSocketRequestResponsePair === "function") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    if (role !== "mac" && role !== "phone") {
      return jsonResponse({ error: "Invalid role" }, 400);
    }

    const sockets = this.ctx.getWebSockets();
    if (sockets.length >= MAX_SOCKETS_PER_ROOM) {
      return jsonResponse({ error: "Room is full" }, 503);
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (role === "mac") {
      // Keep at most one unpaired standby Mac socket so reconnects replace stale sockets cleanly.
      for (const existing of sockets) {
        const meta = this.readMeta(existing);
        if (meta && meta.role === "mac" && meta.pairId === null) {
          this.safeClose(existing, 4409, "Replaced by newer Mac standby");
        }
      }
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role: "mac", pairId: null, connectedAt: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }

    // role === "phone": pair immediately with the standby Mac socket, or fail fast.
    const standbyMac = sockets.find((ws) => {
      const meta = this.readMeta(ws);
      return meta && meta.role === "mac" && meta.pairId === null;
    });

    this.ctx.acceptWebSocket(server);

    if (!standbyMac) {
      server.serializeAttachment({ role: "phone", pairId: null, connectedAt: Date.now() });
      this.safeClose(server, 4404, "Mac is not connected to relay");
      return new Response(null, { status: 101, webSocket: client });
    }

    const pairId = crypto.randomUUID();
    const macMeta = this.readMeta(standbyMac) || { role: "mac", connectedAt: Date.now() };
    standbyMac.serializeAttachment({ ...macMeta, role: "mac", pairId });
    server.serializeAttachment({ role: "phone", pairId, connectedAt: Date.now() });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    // Only binary E2E frames are forwarded. Text "ping" is handled via auto-response without waking.
    if (typeof message === "string") {
      if (message === "ping") {
        ws.send("pong");
        return;
      }
      this.closePair(ws, 1003, "Binary frames only");
      return;
    }

    const byteLength = message instanceof ArrayBuffer ? message.byteLength : message.byteLength ?? message.length ?? 0;
    if (byteLength === 0 || byteLength > MAX_FRAME_BYTES) {
      this.closePair(ws, 1009, "Frame exceeds size limit");
      return;
    }

    const meta = this.readMeta(ws);
    if (!meta || !meta.pairId) {
      this.safeClose(ws, 4400, "Socket is not paired");
      return;
    }

    const partner = this.findPartner(meta.pairId, meta.role);
    if (!partner) {
      this.safeClose(ws, 1000, "Peer disconnected");
      return;
    }

    try {
      partner.send(message);
    } catch {
      this.closePair(ws, 1011, "Forwarding failed");
    }
  }

  async webSocketClose(ws) {
    this.closePartner(ws, 1000, "Peer closed");
  }

  async webSocketError(ws) {
    this.closePartner(ws, 1011, "Peer error");
  }

  readMeta(ws) {
    try {
      return ws.deserializeAttachment();
    } catch {
      return null;
    }
  }

  findPartner(pairId, senderRole) {
    const targetRole = senderRole === "mac" ? "phone" : "mac";
    for (const candidate of this.ctx.getWebSockets()) {
      const meta = this.readMeta(candidate);
      if (meta && meta.pairId === pairId && meta.role === targetRole) {
        return candidate;
      }
    }
    return null;
  }

  closePartner(ws, code, reason) {
    const meta = this.readMeta(ws);
    if (!meta || !meta.pairId) return;
    const partner = this.findPartner(meta.pairId, meta.role);
    if (partner) {
      this.safeClose(partner, code, reason);
    }
  }

  closePair(ws, code, reason) {
    this.closePartner(ws, code, reason);
    this.safeClose(ws, code, reason);
  }

  safeClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
  }
}
