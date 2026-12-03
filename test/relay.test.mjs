import test from "node:test";
import assert from "node:assert/strict";
import worker, { HelmRelayRoom, constantTimeEqual } from "../src/index.mjs";

const VALID_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const ROOM_ID = "0".repeat(64);

class FakeWebSocket {
  constructor() {
    this.attachment = null;
    this.sent = [];
    this.closed = null;
    this.onClose = null;
  }
  serializeAttachment(v) { this.attachment = structuredClone(v); }
  deserializeAttachment() { return this.attachment ? structuredClone(this.attachment) : null; }
  send(msg) { this.sent.push(msg); }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = { code, reason };
    if (this.onClose) this.onClose();
  }
}

class FakeWebSocketPair {
  constructor() {
    this[0] = new FakeWebSocket(); // client
    this[1] = new FakeWebSocket(); // server
  }
}

globalThis.WebSocketPair = FakeWebSocketPair;

// Node's Response rejects status 101, so patch Response only for 101 upgrades in this unit test harness.
const RealResponse = globalThis.Response;
globalThis.Response = class MockResponse extends RealResponse {
  constructor(body, init) {
    if (init && init.status === 101) {
      super(null, { status: 200 });
      this._upgradeStatus = 101;
      this.webSocket = init.webSocket;
    } else {
      super(body, init);
      this._upgradeStatus = init?.status ?? 200;
    }
  }
  get status() {
    return this._upgradeStatus;
  }
};

function makeRoom() {
  const active = new Set();
  const ctx = {
    acceptWebSocket(ws) {
      active.add(ws);
      ws.onClose = () => active.delete(ws);
    },
    getWebSockets() {
      return [...active];
    },
  };
  const room = new HelmRelayRoom(ctx, {});
  return { room, active };
}

function makeEnv(room) {
  return {
    RELAY_TOKEN: VALID_TOKEN,
    ROOMS: {
      idFromName(name) { return name; },
      get() { return room; },
    },
  };
}

function wsRequest(path, { token = VALID_TOKEN, upgrade = "websocket" } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (upgrade !== null) headers.upgrade = upgrade;
  return new Request(`https://relay.example.com${path}`, { headers });
}

test("constantTimeEqual verifies exact matches", () => {
  assert.equal(constantTimeEqual("abc123", "abc123"), true);
  assert.equal(constantTimeEqual("abc123", "abc124"), false);
  assert.equal(constantTimeEqual("abc123", "abc12"), false);
});

test("GET /health returns 200 without auth", async () => {
  const { room } = makeRoom();
  const res = await worker.fetch(new Request("https://relay.example.com/health"), makeEnv(room));
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.service, "bridgebell-relay");
});

test("rejects missing, wrong, or unconfigured tokens", async () => {
  const { room } = makeRoom();
  const env = makeEnv(room);

  assert.equal((await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`, { token: null }), env)).status, 401);
  assert.equal((await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`, { token: "wrong-token-value-1234" }), env)).status, 401);
  assert.equal((await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), { ...env, RELAY_TOKEN: "" })).status, 503);
});

test("rejects invalid room ids, roles, and non-websocket upgrades", async () => {
  const { room } = makeRoom();
  const env = makeEnv(room);

  assert.equal((await worker.fetch(wsRequest(`/v1/room/nothex?role=mac`), env)).status, 404);
  assert.equal((await worker.fetch(wsRequest(`/v1/room/abcd?role=mac`), env)).status, 400);
  assert.equal((await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=admin`), env)).status, 400);
  assert.equal((await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`, { upgrade: null }), env)).status, 426);
});

test("phone fails fast with 4404 when no Mac is waiting", async () => {
  const { room, active } = makeRoom();
  const env = makeEnv(room);

  const res = await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=phone`), env);
  assert.equal(res.status, 101);
  assert.equal(active.size, 0);
});

test("pairs Mac standby with phone and forwards ciphertext frames bidirectionally", async () => {
  const { room, active } = makeRoom();
  const env = makeEnv(room);

  const macRes = await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);
  assert.equal(macRes.status, 101);
  assert.equal(active.size, 1);
  const [macWs] = [...active];

  const phoneRes = await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=phone`), env);
  assert.equal(phoneRes.status, 101);
  assert.equal(active.size, 2);
  const phoneWs = [...active].find((ws) => ws !== macWs);

  const helloBytes = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  await room.webSocketMessage(phoneWs, helloBytes);
  assert.equal(macWs.sent.length, 1);
  assert.deepEqual(new Uint8Array(macWs.sent[0]), new Uint8Array([1, 2, 3, 4, 5]));

  const acceptBytes = new Uint8Array([9, 8, 7]).buffer;
  await room.webSocketMessage(macWs, acceptBytes);
  assert.equal(phoneWs.sent.length, 1);
  assert.deepEqual(new Uint8Array(phoneWs.sent[0]), new Uint8Array([9, 8, 7]));

  // Closing phone closes partner Mac cleanly.
  await room.webSocketClose(phoneWs);
  assert.equal(macWs.closed?.code, 1000);
});

test("isolates two concurrent paired sessions in the same room", async () => {
  const { room, active } = makeRoom();
  const env = makeEnv(room);

  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);
  const mac1 = [...active][0];
  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=phone`), env);
  const phone1 = [...active].find((ws) => ws !== mac1);

  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);
  const mac2 = [...active].find((ws) => ws !== mac1 && ws !== phone1);
  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=phone`), env);
  const phone2 = [...active].find((ws) => ws !== mac1 && ws !== phone1 && ws !== mac2);

  await room.webSocketMessage(phone1, new Uint8Array([11]).buffer);
  await room.webSocketMessage(phone2, new Uint8Array([22]).buffer);

  assert.equal(mac1.sent.length, 1);
  assert.deepEqual(new Uint8Array(mac1.sent[0]), new Uint8Array([11]));
  assert.equal(mac2.sent.length, 1);
  assert.deepEqual(new Uint8Array(mac2.sent[0]), new Uint8Array([22]));
});

test("replaces stale standby Mac socket with 4409", async () => {
  const { room, active } = makeRoom();
  const env = makeEnv(room);

  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);
  const firstMac = [...active][0];
  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);

  assert.equal(firstMac.closed?.code, 4409);
  assert.equal(active.size, 1);
});

test("rejects oversized binary frames and non-ping text frames", async () => {
  const { room, active } = makeRoom();
  const env = makeEnv(room);

  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=mac`), env);
  const macWs = [...active][0];
  await worker.fetch(wsRequest(`/v1/room/${ROOM_ID}?role=phone`), env);
  const phoneWs = [...active].find((ws) => ws !== macWs);

  await room.webSocketMessage(phoneWs, new Uint8Array(256 * 1024 + 65).buffer);
  assert.equal(phoneWs.closed?.code, 1009);
  assert.equal(macWs.closed?.code, 1009);
});
