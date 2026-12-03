import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocket } from "ws";
import { splitBoundedAiLines, startBrowserBridgeServer } from "../src/browser-server.js";
import { defineBridgeGameConfig } from "../src/config.js";
import { ensureKeyPair } from "../src/openssh.js";

const TOKEN = "unit-test-token";
const ORIGIN = "http://127.0.0.1:4174";

test("AI framing bounds complete lines and the remaining suffix independently", () => {
  const first = JSON.stringify({ type: "map_static", data: "x".repeat(600_000) }) + "\n";
  const second = JSON.stringify({ type: "status", data: "y".repeat(600_000) }) + "\n";
  const split = splitBoundedAiLines("", first + second);
  assert.equal(split.lines.length, 2);
  assert.equal(split.suffix, "");
  assert.equal(JSON.parse(split.lines[1]).type, "status");
  assert.deepEqual(splitBoundedAiLines("a", "b\nnext").lines, ["ab"]);
  assert.equal(splitBoundedAiLines("a", "b\nnext").suffix, "next");
  assert.deepEqual(splitBoundedAiLines("", "abc\r\n", 4).lines, ["abc\r"]);
  assert.throws(() => splitBoundedAiLines("", "abcd\r\n", 4), RangeError);
  assert.deepEqual(splitBoundedAiLines("é", "\n", 2).lines, ["é"]);
  assert.throws(() => splitBoundedAiLines("é", "x\n", 2), RangeError);
  assert.throws(() => splitBoundedAiLines("", "z".repeat(5), 4), RangeError);
});

test("browser bridge rejects bad token and wrong origin before opening a session", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    await assertRejected(bridge.port, "bad-token", ORIGIN);
    await assertRejected(bridge.port, TOKEN, "http://attacker.invalid");
    const endpoint = `http://127.0.0.1:${bridge.port}/play/terrain-masks`;
    const headers = { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'x-incarnate-browser-session': randomUUID(), 'content-type':'application/json' };
    assert.equal((await fetch(endpoint, {method:'POST',headers:{...headers,authorization:'Bearer bad'},body:'{}'})).status,403);
    assert.equal((await fetch(endpoint, {method:'POST',headers:{...headers,origin:'http://attacker.invalid'},body:'{}'})).status,403);
    assert.equal((await fetch(endpoint, {method:'POST',headers,body:'{}'})).status,403);
    assert.equal(mockAi.received.length, 0, "policy-rejected browsers should not connect to the AI socket");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("local terrain uses an independently authenticated control socket", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({sendLocalTerrain:true});
  const bridge = await startBrowserBridgeServer({aiHost:'127.0.0.1',aiPort:mockAi.port,wsHost:'127.0.0.1',wsPort:0,
    account:'matt',keyLabel:'device',keyPath:key.path,character:'Matthew_mage',radius:6,sessionToken:TOKEN,allowedOrigin:ORIGIN});
  const id=randomUUID(); const browser=await connectBrowser(bridge.port,id);
  try {
    browser.ws.send(JSON.stringify({type:'client_capabilities',layeredTerrainV1:true}));
    await waitFor(() => browser.packets.some(p => p.type === 'session_ready'), 'ready');
    const keyId='terrain-mask/'+'a'.repeat(64);
    const res=await fetch(`http://127.0.0.1:${bridge.port}/play/terrain-masks`,{method:'POST',headers:{origin:ORIGIN,
      authorization:`Bearer ${TOKEN}`,'x-incarnate-browser-session':id,'content-type':'application/json'},body:JSON.stringify({attachmentId:'attachment',mapId:'world',viewportRevision:1,cells:[{x:1,y:2,maskAssetKey:keyId}]})});
    assert.equal(res.status,200);
    assert.equal((await res.json() as {files:unknown[]}).files.length,1);
    assert.equal(mockAi.connectionCount,2);
    assert.equal(mockAi.received.filter(p => p.type === 'local_terrain_mask_batch').length,1);
    assert.ok(mockAi.received.some(p => p.type === 'client_capabilities' && p.layeredTerrainV1 === true));
  } finally { browser.ws.close(); await bridge.close(); await mockAi.close(); key.close(); }
});

test("browser bridge refuses to start without a session token", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  try {
    await assert.rejects(
      () => startBrowserBridgeServer({
        aiHost: "127.0.0.1",
        aiPort: mockAi.port,
        wsHost: "127.0.0.1",
        wsPort: 0,
        account: "matt",
        keyLabel: "device",
        keyPath: key.path,
        character: "Matthew_mage",
        radius: 6,
        sessionToken: "",
        allowedOrigin: ORIGIN
      }),
      /session token/
    );
  } finally {
    await mockAi.close();
    key.close();
  }
});

test("status is bearer protected and reports bridge identity separately from game readiness", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN,
    instanceId: "launcher-owner-id",
    ownerHost: "game.example",
    ownerAccount: "matt",
    ownerKeyLabel: "laptop",
    keyFingerprint: "SHA256:public-key-fingerprint",
    lifecycleTimings: { initialAttachTimeoutMs: 2_000 }
  });

  try {
    const url = `http://127.0.0.1:${bridge.port}/__incarnate/status`;
    assert.equal((await fetch(url)).status, 401, "status must require the bridge session token");
    assert.equal((await fetch(url, { headers: { Authorization: "Bearer wrong-token" } })).status, 401);
    const waitingResponse = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(waitingResponse.status, 200);
    const waiting = await waitingResponse.json() as Record<string, unknown>;
    assert.equal(waiting.instanceId, "launcher-owner-id");
    assert.equal(waiting.host, "game.example");
    assert.equal(waiting.ownerAccount, "matt");
    assert.equal(waiting.ownerKeyLabel, "laptop");
    assert.equal(waiting.keyFingerprint, "SHA256:public-key-fingerprint");
    assert.equal(waiting.state, "waiting");
    assert.equal(waiting.sessionState, "not_started");
    assert.equal(waiting.browserAttached, false);

    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");
    const attachedResponse = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const attached = await attachedResponse.json() as Record<string, unknown>;
    assert.equal(attached.state, "attached");
    assert.equal(attached.sessionState, "ready");
    assert.equal(attached.browserAttached, true);
    assert.equal(attached.account, "matt");
    assert.equal(attached.character, "Matthew_mage");

    const unauthorized = new WebSocket(`ws://127.0.0.1:${bridge.port}?token=wrong-token`, {
      headers: { Origin: ORIGIN }
    });
    const [closeCode] = await once(unauthorized, "close") as [number, Buffer];
    assert.equal(closeCode, 1008, "an invalid token cannot control the live session");
    assert.equal(client.ws.readyState, WebSocket.OPEN, "rejecting another socket leaves the owning browser attached");

    client.ws.send(JSON.stringify({ type: "bridge_disconnect" }));
    await once(client.ws, "close");
    await bridge.closed;
    await waitFor(() => mockAi.closedConnectionCount === 1, "disconnect should close the game socket");
    assert.equal(mockAi.connectionCount, 1, "disconnect closes the existing upstream instead of opening another session");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser reconnect cancels the detach timer and stale timer generation", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN,
    lifecycleTimings: {
      initialAttachTimeoutMs: 2_000,
      reconnectGraceMs: 100,
      browserPingIntervalMs: 500,
      browserPongTimeoutMs: 1_000,
      closeTimeoutMs: 50
    }
  });

  try {
    const first = await connectBrowser(bridge.port);
    await waitFor(() => hasReadyBrowserSession(first.packets), "initial browser should be ready");
    first.ws.close();
    await once(first.ws, "close");
    await waitForStatusState(bridge.port, TOKEN, "detached");
    await delay(40);

    const second = await connectBrowser(bridge.port);
    await waitFor(() => hasReadyBrowserSession(second.packets), "replacement browser should resume the session");
    await delay(100);
    assert.equal(mockAi.connectionCount, 1, "reload reuses the original AI session");
    assert.equal(second.ws.readyState, WebSocket.OPEN, "the old detach timer must not close a reattached browser");
    await waitForStatusState(bridge.port, TOKEN, "attached");

    second.ws.close();
    await once(second.ws, "close");
    await waitForStatusState(bridge.port, TOKEN, "detached");
    await bridge.closed;
    await waitFor(() => mockAi.closedConnectionCount === 1, "expired reconnect grace should close the game socket");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("supervised bridge accepts a fresh session after reconnect grace expires", async () => {
  const key=createTestKey(); const mockAi=await startMockAiServer();
  const bridge=await startBrowserBridgeServer({aiHost:'127.0.0.1',aiPort:mockAi.port,wsHost:'127.0.0.1',wsPort:0,
    account:'matt',keyLabel:'device',keyPath:key.path,character:'Matthew_mage',radius:6,
    sessionToken:TOKEN,allowedOrigin:ORIGIN,keepAlive:true,lifecycleTimings:{reconnectGraceMs:50,initialAttachTimeoutMs:50}});
  try {
    await delay(100);
    const first=await connectBrowser(bridge.port); await waitFor(()=>hasReadyBrowserSession(first.packets),'first ready');
    first.ws.close(); await once(first.ws,'close'); await waitFor(()=>mockAi.closedConnectionCount===1,'old session closed');
    const second=await connectBrowser(bridge.port); await waitFor(()=>hasReadyBrowserSession(second.packets),'replacement ready');
    assert.equal(mockAi.connectionCount,2); second.ws.close();
  } finally { await bridge.close(); await mockAi.close(); key.close(); }
});

test("browser IDs isolate sessions, replay their own selection, and clean up independently", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ recognizeProbe: true, selectionId: "selection-17" });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port, wsHost: "127.0.0.1", wsPort: 0,
    account: "", keyLabel: "device", keyPath: key.path, character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN,
    lifecycleTimings: { reconnectGraceMs: 2_000, closeTimeoutMs: 50 }
  });
  try {
    const firstId = randomUUID();
    const first = await connectBrowser(bridge.port, firstId);
    await waitFor(() => hasReadyBrowserSession(first.packets), "first browser should select the configured character");
    first.ws.close();
    await once(first.ws, "close");
    const second = await connectBrowser(bridge.port, randomUUID());
    await waitFor(() => hasReadyBrowserSession(second.packets), "second browser should reach the roster");
    assert(second.packets.some((packet) => packet.type === "character_list"));
    assert(!second.packets.some((packet) => packet.type === "character_selected"));
    assert.equal(mockAi.received.filter((packet) => packet.type === "character_select").length, 1);
    assert.equal(mockAi.connectionCount, 2);

    const replacement = await connectBrowser(bridge.port, firstId);
    await waitFor(() => hasReadyBrowserSession(replacement.packets), "replacement should replay its session");
    assert(replacement.packets.some((packet) => packet.type === "character_selected" && packet.selectionId === "selection-17"));
    assert.equal(mockAi.connectionCount, 2);
    assert.equal(second.ws.readyState, WebSocket.OPEN);

    const replay = await connectBrowser(bridge.port, firstId);
    const [code] = await once(replacement.ws, "close") as [number, Buffer];
    assert.equal(code, 4001);
    await waitFor(() => hasReadyBrowserSession(replay.packets), "same-ID replacement should replay its session");
    assert.equal(mockAi.connectionCount, 2);
    assert.equal(mockAi.received.filter((packet) => packet.type === "character_select").length, 1);

    replay.ws.send(JSON.stringify({ type: "bridge_disconnect" }));
    await once(replay.ws, "close");
    await waitFor(() => mockAi.closedConnectionCount === 1, "only the disconnected upstream should close");
    assert.equal(second.ws.readyState, WebSocket.OPEN);
    await waitForStatusState(bridge.port, TOKEN, "attached");
    second.ws.close();
    await bridge.closed;
    await waitFor(() => mockAi.closedConnectionCount === 2, "the final upstream should close after grace");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser IDs reject malformed and excessive sessions without disturbing existing sessions", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port, wsHost: "127.0.0.1", wsPort: 0,
    account: "", keyLabel: "device", keyPath: key.path, character: "", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    for (const query of ["browserSessionId=", "browserSessionId=bad", `browserSessionId=${randomUUID()}&browserSessionId=${randomUUID()}`]) {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}?token=${TOKEN}&${query}`, { headers: { Origin: ORIGIN } });
      const [code] = await once(ws, "close") as [number, Buffer];
      assert.equal(code, 1008);
    }
    assert.equal(mockAi.connectionCount, 0);
    const clients = await Promise.all(Array.from({ length: 8 }, () => connectBrowser(bridge.port, randomUUID())));
    await waitFor(() => mockAi.connectionCount === 8, "all allowed sessions should connect");
    const excess = await connectBrowser(bridge.port, randomUUID());
    const [code] = await once(excess.ws, "close") as [number, Buffer];
    assert.equal(code, 1008);
    assert(clients.every(({ ws }) => ws.readyState === WebSocket.OPEN));
    assert.equal(mockAi.connectionCount, 8);
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("a replacement browser replays the original character selection without reconnecting the game socket", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ recognizeProbe: true, selectionId: "replacement-selection-17" });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN,
    lifecycleTimings: {
      initialAttachTimeoutMs: 2_000,
      reconnectGraceMs: 100,
      browserPingIntervalMs: 500,
      browserPongTimeoutMs: 1_000,
      closeTimeoutMs: 50
    }
  });

  try {
    const first = await connectBrowser(bridge.port);
    await waitFor(() => hasReadyBrowserSession(first.packets), "first browser should be ready");
    assert(first.packets.some((packet) => packet.type === "character_selected"
      && packet.selectionId === "replacement-selection-17"), "initial browser receives the upstream selection id");

    const second = await connectBrowser(bridge.port);
    const [closeCode, closeReason] = await once(first.ws, "close") as [number, Buffer];
    assert.equal(closeCode, 4001, "replacement is explicit so the old browser does not auto-reconnect");
    assert.match(closeReason.toString(), /replaced/i);
    await waitFor(() => hasReadyBrowserSession(second.packets), "replacement browser should resume the session");
    assert(second.packets.some((packet) => packet.type === "character_selected"
      && packet.selectionId === "replacement-selection-17"), "replacement replays the original selection id");
    assert.equal((await fetch(`http://127.0.0.1:${bridge.port}/__incarnate/status`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    }).then((response) => response.json()) as Record<string, unknown>).state, "attached");
    assert.equal(mockAi.connectionCount, 1, "replacing a browser keeps one authenticated game session");
    assert.equal(mockAi.received.filter((packet) => packet.type === "character_select").length, 1,
      "replaying selection does not select the character again");

    second.ws.send(JSON.stringify({ type: "bridge_disconnect" }));
    await once(second.ws, "close");
    await bridge.closed;
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("packed static payloads pass unchanged and legacy replacement receives ordinary cells", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ sendMapOnQuery: true, sendPackedMapOnQuery: true, ackCapabilities: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port, wsHost: "127.0.0.1", wsPort: 0,
    account: "matt", keyLabel: "device", keyPath: key.path, character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    const first = await connectBrowser(bridge.port);
    first.ws.send(JSON.stringify({ type: "client_capabilities", compactMapStaticPackedV1: true, compactMapStaticV2: true }));
    await waitFor(() => first.packets.some((packet) => packet.type === "map_static"), "packed map baseline");
    const packed = first.packets.find((packet) => packet.type === "map_static")!;
    assert.equal(packed.cellEncoding, "palette-v2-packed");
    assert.equal(packed.cellIdBits, 1);
    assert.equal(packed.cellIdsPacked, "gA==");
    assert.deepEqual(packed.cellPalette, [["floor", 1]]);
    assert.deepEqual(packed.cellProperties, [{ blocking: false, tags: [] }]);
    assert.equal("cellIds" in packed, false);
    const second = await connectBrowser(bridge.port);
    await waitFor(() => second.packets.some((packet) => packet.type === "map_static"), "legacy replacement baseline");
    assert.deepEqual(second.packets.find((packet) => packet.type === "map_static")!.cells,
      [{ x: 0, y: 0, tile: "floor", blocking: false, tags: [] }]);
    assert.equal(mockAi.connectionCount, 1);
    second.ws.close(); await once(second.ws, "close");
  } finally { await bridge.close(); await mockAi.close(); key.close(); }
});

test("replacement browser negotiates before map replay on the same game socket", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({
    sendMapOnQuery: true, ackCapabilities: true, sendPriorMapOnCapabilities: true
  });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port,
    wsHost: "127.0.0.1", wsPort: 0,
    account: "matt", keyLabel: "device", keyPath: key.path,
    character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });

  try {
    const first = await connectBrowser(bridge.port);
    first.ws.send(JSON.stringify({ type: "client_capabilities", assetDeliveryVersion: 3, viewportDeltas: true,
      viewportStatusPatchV1: true, worldViewportV1: true, terrainRefsV1: true, compactMapStaticV1: true, compactMapStaticV2: true, compactMapStaticPackedV1: true }));
    await waitFor(() => first.packets.some((packet) => packet.type === "map_static"), "compact first baseline");
    assert(first.packets.some((packet) => packet.type === "map_static" && packet.cellEncoding === "palette-v1"));

    const second = await connectBrowser(bridge.port);
    await waitFor(() => second.packets.some((packet) => packet.type === "map_static"), "legacy replacement baseline");
    assert(second.packets.some((packet) => packet.type === "map_static" && Array.isArray(packet.cells)));
    assert(!second.packets.some((packet) => packet.type === "map_static" && packet.cellEncoding === "palette-v1"),
      "old browser never sees the previous attachment's compact mode");
    const capabilities = mockAi.received.filter((packet) => packet.type === "client_capabilities");
    assert.equal(capabilities.length, 2);
    assert.equal(capabilities[0].compactMapStaticV1, true);
    assert.equal(capabilities[0].compactMapStaticV2, true,
      "the explicit static v2 opt-in reaches the current Java attachment");
    assert.equal(capabilities[0].assetDeliveryVersion, 3,
      "the stable asset-delivery protocol version reaches the current Java attachment");
    assert.equal(capabilities[0].compactMapStaticPackedV1, true, "explicit packed IDs reach Java");
    assert.equal(capabilities[0].viewportStatusPatchV1, true);
    assert.equal(capabilities[0].worldViewportV1, true,
      "the continuous world viewport opt-in reaches the current Java attachment");
    assert.equal(capabilities[0].terrainRefsV1, true, "explicit terrain references reach the game server");
    assert.equal(capabilities[1].terrainRefsV1, false, "terrain references reset for a legacy replacement");
    assert.equal(capabilities[1].compactMapStaticV1, false);
    assert.equal(capabilities[1].compactMapStaticV2, false,
      "static v2 support resets for a legacy replacement");
    assert.equal("assetDeliveryVersion" in capabilities[1], false,
      "a replacement without asset delivery support does not inherit the previous browser version");
    assert.equal(capabilities[1].compactMapStaticPackedV1, false, "packed IDs reset for a legacy replacement");
    assert.equal(capabilities[1].viewportDeltas, false, "viewport deltas reset for a legacy replacement");
    assert.equal(capabilities[1].compactCellsV1, false, "broad cell support resets for a legacy replacement");
    assert.equal(capabilities[1].viewportStatusPatchV1, false, "status patches reset for a legacy replacement");
    assert.equal(capabilities[1].worldViewportV1, false,
      "continuous world viewport support resets for a legacy replacement");
    const third = await connectBrowser(bridge.port);
    third.ws.send(JSON.stringify({ type: "client_capabilities", viewportDeltas: true,
      viewportStatusPatchV1: true, worldViewportV1: true, terrainRefsV1: true, compactMapStaticV1: true, compactMapStaticV2: true, compactMapStaticPackedV1: true, compactCellsV1: true }));
    await waitFor(() => third.packets.some((packet) => packet.type === "map_static"), "compact replacement baseline");
    assert(third.packets.some((packet) => packet.type === "map_static" && packet.cellEncoding === "palette-v1"));
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.viewportStatusPatchV1, true,
      "a new attachment can opt back in to status patches");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.compactCellsV1, true,
      "the complete cell codec opt-in reaches the current Java attachment");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.compactMapStaticV2, true,
      "a new attachment can opt back in to static v2");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.compactMapStaticPackedV1, true,
      "replacement can explicitly opt back in to packed IDs");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.worldViewportV1, true,
      "a new attachment can opt back in to continuous world viewports");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.terrainRefsV1, true,
      "a replacement can explicitly opt back in to terrain references");
    const fourth = await connectBrowser(bridge.port);
    fourth.ws.send(JSON.stringify({ type: "client_capabilities", worldViewportV1: "true", terrainRefsV1: "true", compactMapStaticPackedV1: "true" }));
    await waitFor(() => fourth.packets.some((packet) => packet.type === "map_static"), "invalid opt-in replacement baseline");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.worldViewportV1, false,
      "only a boolean true opts in to continuous world viewports");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.compactMapStaticPackedV1, false,
      "packed IDs require boolean true");
    assert.equal(mockAi.received.filter((packet) => packet.type === "client_capabilities").at(-1)?.terrainRefsV1, false,
      "terrain references require boolean true");
    assert.equal(mockAi.connectionCount, 1);
    fourth.ws.close();
    await once(fourth.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("terrain mask commands and batch/page packets pass through unchanged", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ ackCapabilities: true, sendTerrainMasks: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port, wsHost: "127.0.0.1", wsPort: 0,
    account: "matt", keyLabel: "device", keyPath: key.path, character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    const browser = await connectBrowser(bridge.port);
    browser.ws.send(JSON.stringify({ type: "client_capabilities", terrainRefsV1: true }));
    await waitFor(() => browser.packets.some((packet) => packet.type === "session_ready"), "browser activation");
    const scope = { attachmentId: "1", generation: 1, selectionId: "selection-1" };
    const pull = { type: "terrain_mask_pull", ...scope, requestId: "mask-1", viewportRevision: 12,
      cursor: 0, bounds: { left: 1, top: 2, width: 3, height: 4 }, stream: true, credits: 2 };
    browser.ws.send(JSON.stringify(pull));
    await waitFor(() => browser.packets.some((packet) => packet.type === "terrain_mask_batch"), "terrain mask batch");
    assert.deepEqual(mockAi.received.find((packet) => packet.type === "terrain_mask_pull"), { schemaVersion: 1, ...pull });
    assert.deepEqual(browser.packets.find((packet) => packet.type === "terrain_mask_batch"),
      { type: "terrain_mask_batch", ...scope, requestId: "mask-1", viewportRevision: 12, mapName: "World", catalogGeneration: 9,
        cursor: 0, nextCursor: 1, ackToken: "batch-ack",
        pages: [{ originX: 0, originY: 0, width: 8, height: 8, sha256: "c".repeat(64),
          data: "YWJj", terrainRefs: [[4, 5, "a".repeat(32)]] }] });
    const credit = { type: "terrain_mask_credit", ...scope, requestId: "mask-1", viewportRevision: 12, ackToken: "batch-ack" };
    browser.ws.send(JSON.stringify(credit));
    await waitFor(() => browser.packets.some((packet) => packet.type === "terrain_mask_page"), "terrain mask page");
    assert.deepEqual(mockAi.received.find((packet) => packet.type === "terrain_mask_credit"), { schemaVersion: 1, ...credit });
    assert.deepEqual(browser.packets.find((packet) => packet.type === "terrain_mask_page"),
      { type: "terrain_mask_page", ...scope, requestId: "mask-1", viewportRevision: 12, mapName: "World",
        catalogGeneration: 9, cursor: 1, done: true });
    browser.ws.close(); await once(browser.ws, "close");
  } finally { await bridge.close(); await mockAi.close(); key.close(); }
});

test("browser capabilities survive a delayed game hello", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ helloDelayMs: 650, sendMapOnQuery: true, ackCapabilities: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port,
    wsHost: "127.0.0.1", wsPort: 0,
    account: "matt", keyLabel: "device", keyPath: key.path,
    character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    const client = await connectBrowser(bridge.port);
    client.ws.send(JSON.stringify({ type: "client_capabilities", compactMapStaticV1: true }));
    await waitFor(() => client.packets.some((packet) => packet.type === "map_static"), "compact delayed-hello map");
    assert(client.packets.some((packet) => packet.type === "map_static" && packet.cellEncoding === "palette-v1"));
    const ackIndex = client.packets.findIndex((packet) => packet.type === "client_capabilities_ack");
    const staticIndex = client.packets.findIndex((packet) => packet.type === "map_static");
    assert(ackIndex >= 0 && ackIndex < staticIndex, "activation ack precedes map data");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("activation survives a game hello delayed beyond the former five-second timeout", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ helloDelayMs: 5_300, sendMapOnQuery: true, ackCapabilities: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port, wsHost: "127.0.0.1", wsPort: 0,
    account: "matt", keyLabel: "device", keyPath: key.path, character: "Matthew_mage", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    const client = await connectBrowser(bridge.port);
    client.ws.send(JSON.stringify({ type: "client_capabilities", compactMapStaticV1: true }));
    await waitFor(() => client.packets.some((packet) => packet.type === "map_static"), "late hello should activate", 7_000);
    assert.equal(client.ws.readyState, WebSocket.OPEN);
    assert.equal(mockAi.connectionCount, 1);
    assert.equal(mockAi.closedConnectionCount, 0);
    assert(client.packets.some((packet) => packet.type === "session_state" && String(packet.message).includes("Still waiting")));
    assert(!client.packets.some((packet) => packet.code === "browser_activation_timeout"));
    assert(client.packets.some((packet) => packet.type === "map_static" && packet.cellEncoding === "palette-v1"));
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("replacing a browser during key probe replays the account setup result", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ delayProbeResultMs: 100 });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1", aiPort: mockAi.port,
    wsHost: "127.0.0.1", wsPort: 0,
    account: "", keyLabel: "device", keyPath: key.path,
    character: "", radius: 6,
    sessionToken: TOKEN, allowedOrigin: ORIGIN
  });
  try {
    const first = await connectBrowser(bridge.port);
    first.ws.send(JSON.stringify({ type: "client_capabilities", compactMapStaticV1: true }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "auth_key_probe"), "key probe started");
    const second = await connectBrowser(bridge.port);
    await waitFor(() => second.packets.some((packet) => packet.type === "auth_key_probe_result"),
      "replacement should receive the account setup result");
    second.ws.close();
    await once(second.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge expires without an initial browser attachment", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN,
    lifecycleTimings: { initialAttachTimeoutMs: 50, closeTimeoutMs: 25 }
  });

  try {
    await bridge.closed;
    assert.equal(mockAi.connectionCount, 0, "no game session starts before an authenticated browser attaches");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser heartbeat expires a silent browser and closes its game session", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN,
    lifecycleTimings: {
      initialAttachTimeoutMs: 2_000,
      reconnectGraceMs: 20,
      browserPingIntervalMs: 20,
      browserPongTimeoutMs: 60,
      closeTimeoutMs: 25
    }
  });
  let closed = false;
  void bridge.closed.then(() => { closed = true; });

  try {
    const packets: Array<Record<string, unknown>> = [];
    const silent = new WebSocket(`ws://127.0.0.1:${bridge.port}?token=${encodeURIComponent(TOKEN)}`, {
      headers: { Origin: ORIGIN },
      autoPong: false
    });
    let pingCount = 0;
    silent.on("ping", () => { pingCount += 1; });
    silent.on("message", (data) => packets.push(JSON.parse(String(data))));
    await once(silent, "open");
    await waitFor(() => closed, "a browser that stops answering WebSocket pings should be disconnected");
    await waitFor(() => mockAi.closedConnectionCount === 1, "silent-browser cleanup should close the game socket");
    assert(pingCount > 0, "the bridge probes browser liveness with protocol pings");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("CLI exits after an authenticated browser requests bridge disconnect", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const child = spawn(process.execPath, [
    cliPath,
    "browser",
    "start",
    "--ai-host", "127.0.0.1",
    "--ai-port", String(mockAi.port),
    "--ws-host", "127.0.0.1",
    "--ws-port", "0",
    "--browser-origin", ORIGIN,
    "--session-token", TOKEN,
    "--key-path", key.path,
    "--account", "",
    "--character", "Matthew_mage"
  ], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;

  try {
    await waitFor(() => output.includes("bridge listening on"), "CLI should announce the browser bridge");
    assert(!output.includes(TOKEN), "CLI logs must not disclose the session token");
    const port = Number(output.match(/bridge listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]);
    assert(Number.isInteger(port) && port > 0, "CLI should report its assigned bridge port");
    const browser = await connectBrowser(port);
    browser.ws.send(JSON.stringify({ type: "bridge_disconnect" }));
    const [exitCode] = await exited;
    assert.equal(exitCode, 0, "CLI should exit cleanly after bridge shutdown");
    await waitFor(() => mockAi.closedConnectionCount === 1, "CLI shutdown should close the upstream game socket");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
    await mockAi.close();
    key.close();
  }
});

test("oversized AI JSON lines close the browser session", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ sendOversizedLineAfterHello: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitForError(client.packets, "ai_message_too_large");
    await waitFor(
      () => client.ws.readyState === WebSocket.CLOSING || client.ws.readyState === WebSocket.CLOSED,
      "browser socket should close after oversized AI JSON"
    );
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("coalesced AI lines are bounded individually", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ sendCoalescedValidLinesAfterHello: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.filter((packet) => packet.type === "large_test").length === 2,
      "both individually valid lines should reach the browser");
    assert.equal(client.ws.readyState, WebSocket.OPEN);
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("authenticated browser bridge signs auth, auto-selects the character, and relays allowed commands", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 9,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");

    assert(mockAi.received.some((packet) => packet.type === "client_capabilities"));
    assert(mockAi.received.some((packet) => packet.type === "auth_begin" && packet.account === "matt" && packet.keyLabel === "device"));
    assert(mockAi.received.some((packet) => packet.type === "auth_complete" && String(packet.signature).includes("BEGIN SSH SIGNATURE")));
    assert(mockAi.received.some((packet) => packet.type === "character_select" && packet.character === "Matthew_mage" && packet.radius === 9));
    assert(mockAi.received.some((packet) => packet.type === "query_viewport"));

    client.ws.send(JSON.stringify({ type: "move", direction: "east", count: 1 }));
    client.ws.send(JSON.stringify({ type: "payments_command", action: "status" }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "move"), "move should relay");
    await waitFor(() => mockAi.received.some((packet) => packet.type === "payments_command"), "payment commands should relay to server authorization");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge forwards open-ended game commands to AI socket", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");

    client.ws.send(JSON.stringify({ type: "shell", command: "server-authorized-command" }));
    client.ws.send(JSON.stringify({ type: "future_server_command", payload: { ok: true } }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "shell"), "unknown game command should relay");
    await waitFor(() => mockAi.received.some((packet) => packet.type === "future_server_command"), "future server command should relay");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge forwards new server commands without bridge catalog updates", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");

    client.ws.send(JSON.stringify({ type: "ops_dashboard_request" }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "ops_dashboard_request"), "SysOps dashboard command should relay");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge can run with a non-Incarnate protocol config", async () => {
  const gameConfig = defineBridgeGameConfig({
    gameId: "test-game",
    displayName: "Test Game",
    signingNamespace: "test-game-auth",
    protocol: {
      clientCapabilities: "client_features",
      authBegin: "login_begin",
      authChallenge: "login_challenge",
      authComplete: "login_complete",
      authResult: "login_result",
      authChallengePayloadField: "payload",
      characterList: ["hero_list"],
      characterSelected: "hero_selected",
      characterSelect: "hero_select",
      queryViewport: "viewport_query"
    }
  });
  const key = createTestKey();
  const mockAi = await startCustomProtocolAiServer();
  const bridge = await startBrowserBridgeServer({
    gameConfig,
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "player",
    keyLabel: "device",
    keyPath: key.path,
    character: "Ada",
    radius: 5,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "custom protocol session should become ready");

    assert(mockAi.received.some((packet) => packet.type === "client_features"));
    assert(mockAi.received.some((packet) => packet.type === "login_begin" && packet.account === "player"));
    assert(mockAi.received.some((packet) => packet.type === "login_complete" && String(packet.signature).includes("BEGIN SSH SIGNATURE")));
    assert(mockAi.received.some((packet) => packet.type === "hero_select" && packet.character === "Ada"));
    assert(mockAi.received.some((packet) => packet.type === "viewport_query"));

    client.ws.send(JSON.stringify({ type: "new_game_command" }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "new_game_command"), "custom protocol command should relay");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge rejects missing command type", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");
    const before = mockAi.received.length;

    client.ws.send(JSON.stringify({ direction: "east" }));
    await waitForError(client.packets, "invalid_browser_command");
    await delay(50);
    assert.equal(mockAi.received.length, before, "missing command type must not reach the server");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge rejects empty command type", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");
    const before = mockAi.received.length;

    client.ws.send(JSON.stringify({ type: "" }));
    client.ws.send(JSON.stringify({ type: "   " }));
    await waitForError(client.packets, "invalid_browser_command");
    await delay(50);
    assert.equal(mockAi.received.length, before, "empty command types must not reach the server");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge rejects non-string command type", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");
    const before = mockAi.received.length;

    client.ws.send(JSON.stringify({ type: 42 }));
    await waitForError(client.packets, "invalid_browser_command");
    await delay(50);
    assert.equal(mockAi.received.length, before, "non-string command type must not reach the server");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge keeps reserved local messages off the AI socket", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");
    const before = mockAi.received.length;

    client.ws.send(JSON.stringify({ type: "client_debug", source: "test", event: "click" }));
    client.ws.send(JSON.stringify({ type: "bridge_device_key" }));
    await waitFor(() => client.packets.some((packet) => packet.type === "bridge_device_key"), "device key should be answered locally");
    await delay(50);
    assert.equal(mockAi.received.length, before, "reserved local messages must not reach the server");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("browser bridge blocks malformed, oversized, and browser-managed account commands", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "matt",
    keyLabel: "device",
    keyPath: key.path,
    character: "Matthew_mage",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_ready"), "session should become ready");

    client.ws.send("{bad");
    await waitForError(client.packets, "invalid_browser_json");

    for (const invalid of ["null", "[]", "42"]) {
      const priorErrors = client.packets.filter((packet) => packet.type === "session_error" && packet.code === "invalid_browser_json").length;
      client.ws.send(invalid);
      await waitFor(
        () => client.packets.filter((packet) => packet.type === "session_error" && packet.code === "invalid_browser_json").length > priorErrors,
        `${invalid} must be rejected as a JSON command object`
      );
      assert.equal(client.ws.readyState, WebSocket.OPEN, "invalid JSON values must not crash the bridge");
    }

    client.ws.send("x".repeat(70_000));
    await waitForError(client.packets, "browser_message_too_large");

    for (const command of [
      { type: "auth_key_probe", keyLabel: "device" },
      { type: "auth_begin", account: "matt", keyLabel: "device" },
      { type: "auth_complete", signature: "attacker-controlled" },
      { type: "account_create_begin", account: "evil", keyLabel: "device" },
      { type: "account_create_complete", signature: "attacker-controlled" },
      { type: "account_add_key_begin", keyLabel: "second-device" },
      { type: "account_add_key_complete", signature: "attacker-controlled" }
    ]) {
      const before = mockAi.received.length;
      client.ws.send(JSON.stringify(command));
      await waitForError(client.packets, "account_command_forbidden");
      await delay(50);
      assert.equal(mockAi.received.slice(before).some((packet) => packet.type === command.type), false, `${command.type} must not leak upstream`);
    }

    client.ws.send(JSON.stringify({ type: "look_tile", x: 1, y: 1 }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "look_tile"), "session should keep working after rejected frames");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("account setup session permits account creation and injects local public key metadata", async () => {
  const key = createTestKey();
  const publicKey = readFileSync(`${key.path}.pub`, "utf8").trim();
  const mockAi = await startMockAiServer();
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "session_state" && packet.state === "ready"), "setup session should become ready");
    await waitFor(() => mockAi.received.some((packet) => packet.type === "auth_key_probe"), "accountless session should probe local device key");
    const probe = mockAi.received.find((packet) => packet.type === "auth_key_probe");
    assert.equal(probe?.keyLabel, "device");
    assert.equal(probe?.publicKey, publicKey);
    assert(client.packets.some((packet) => packet.type === "auth_key_probe_result" && packet.status === "unknown"));

    client.ws.send(JSON.stringify({ type: "account_create_begin", account: "newplayer" }));
    await waitFor(() => mockAi.received.some((packet) => packet.type === "account_create_begin"), "account create should relay during setup");
    const accountCreate = mockAi.received.find((packet) => packet.type === "account_create_begin");
    assert.equal(accountCreate?.keyLabel, "device");
    assert.equal(accountCreate?.publicKey, publicKey);
    await waitFor(() => mockAi.received.some((packet) => packet.type === "account_create_complete"), "bridge should sign account create challenge");

    client.ws.send(JSON.stringify({ type: "account_add_key_begin", keyLabel: "second" }));
    await waitForError(client.packets, "account_command_forbidden");

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("accountless browser bridge signs recognized key probe challenges", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ recognizeProbe: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => client.packets.some((packet) => packet.type === "character_list"), "recognized probe should authenticate");

    assert(mockAi.received.some((packet) => packet.type === "auth_key_probe"));
    assert(mockAi.received.some((packet) => packet.type === "auth_complete" && String(packet.signature).includes("BEGIN SSH SIGNATURE")));
    assert(client.packets.some((packet) => packet.type === "auth_key_probe_result" && packet.status === "recognized"));

    client.ws.close();
    await once(client.ws, "close");
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

test("AI ping is answered locally and malformed AI JSON closes the browser session", async () => {
  const key = createTestKey();
  const mockAi = await startMockAiServer({ sendInvalidJsonAfterHello: true });
  const bridge = await startBrowserBridgeServer({
    aiHost: "127.0.0.1",
    aiPort: mockAi.port,
    wsHost: "127.0.0.1",
    wsPort: 0,
    account: "",
    keyLabel: "device",
    keyPath: key.path,
    character: "",
    radius: 6,
    sessionToken: TOKEN,
    allowedOrigin: ORIGIN
  });

  try {
    const client = await connectBrowser(bridge.port);
    await waitFor(() => mockAi.received.some((packet) => packet.type === "pong" && packet.token === "unit-ping"), "bridge should answer AI ping locally");
    await waitForError(client.packets, "invalid_ai_json");
    await waitFor(
      () => client.ws.readyState === WebSocket.CLOSING || client.ws.readyState === WebSocket.CLOSED,
      "browser socket should close after malformed AI JSON"
    );
  } finally {
    await bridge.close();
    await mockAi.close();
    key.close();
  }
});

function createTestKey() {
  const tempDir = mkdtempSync(join(tmpdir(), "incarnate-browser-test-"));
  const keyPath = join(tempDir, "id_ed25519");
  ensureKeyPair(keyPath, "incarnate-browser-test");
  return {
    path: keyPath,
    close: () => rmSync(tempDir, { recursive: true, force: true })
  };
}

async function assertRejected(port: number, token: string, origin: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}?token=${encodeURIComponent(token)}`, {
    headers: { Origin: origin }
  });
  const [code] = await once(ws, "close") as [number, Buffer];
  assert.equal(code, 1008);
}

async function connectBrowser(port: number, browserSessionId?: string) {
  const packets: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}?token=${encodeURIComponent(TOKEN)}${browserSessionId ? `&browserSessionId=${browserSessionId}` : ""}`, {
    headers: { Origin: ORIGIN }
  });
  ws.on("message", (data) => packets.push(JSON.parse(String(data))));
  await once(ws, "open");
  return { ws, packets };
}

async function waitForError(packets: Array<Record<string, unknown>>, code: string) {
  await waitFor(
    () => packets.some((packet) => packet.type === "session_error" && packet.code === code),
    `expected session_error ${code}`
  );
}

interface MockAiServer {
  port: number;
  received: Array<Record<string, unknown>>;
  readonly connectionCount: number;
  readonly closedConnectionCount: number;
  close: () => Promise<void>;
}

async function startMockAiServer(options: {
  recognizeProbe?: boolean;
  selectionId?: string;
  sendInvalidJsonAfterHello?: boolean;
  sendOversizedLineAfterHello?: boolean;
  sendCoalescedValidLinesAfterHello?: boolean;
  sendMapOnQuery?: boolean;
  sendPackedMapOnQuery?: boolean;
  sendTerrainMasks?: boolean;
  sendLocalTerrain?: boolean;
  ackCapabilities?: boolean;
  sendPriorMapOnCapabilities?: boolean;
  helloDelayMs?: number;
  delayProbeResultMs?: number;
} = {}): Promise<MockAiServer> {
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<net.Socket>();
  let connectionCount = 0;
  let closedConnectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let compactMapStaticV1 = false;
    let compactMapStaticPackedV1 = false;
    let characterSelected = false;
    const sendHello = () => {
      send(socket, { schemaVersion: 1, type: "hello" });
      send(socket, { schemaVersion: 1, type: "ping", token: "unit-ping" });
    };
    if (options.helloDelayMs) {
      setTimeout(sendHello, options.helloDelayMs);
    } else {
      sendHello();
    }
    if (options.sendInvalidJsonAfterHello) {
      setTimeout(() => socket.write("{invalid-json\n"), 20);
    }
    if (options.sendOversizedLineAfterHello) {
      setTimeout(() => socket.write("x".repeat(1024 * 1024 + 1)), 20);
    }
    if (options.sendCoalescedValidLinesAfterHello) {
      setTimeout(() => {
        const line = JSON.stringify({ type: "large_test", data: "x".repeat(600_000) }) + "\n";
        socket.write(line + line);
      }, 800);
    }
    socket.on("error", () => {
      // Bridge shutdown may reset the loopback test connection while closing the CLI process.
    });
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const packet = JSON.parse(line) as Record<string, unknown>;
          received.push(packet);
          if (options.sendLocalTerrain && packet.type === 'local_terrain_mask_batch') {
            const cells=packet.cells as Array<{maskAssetKey:string}>;
            const data=Buffer.from('RIFF0000WEBPabc');
            send(socket,{type:'local_terrain_mask_result',ok:true,attachmentId:packet.attachmentId,mapId:packet.mapId,
              viewportRevision:packet.viewportRevision,files:[{maskAssetKey:cells[0].maskAssetKey,
                sha256:createHash('sha256').update(data).digest('hex'),data:data.toString('base64')}]});
          }
          if (packet.type === "client_capabilities") {
            if (characterSelected && options.sendPriorMapOnCapabilities) {
              send(socket, { type: "map_static", mapName: "Stale Map", widthCells: 1, heightCells: 1,
                cellEncoding: "palette-v1", cellPalette: [{ tile: "stale" }], cellIds: [1] });
            }
            compactMapStaticV1 = packet.compactMapStaticV1 === true;
            compactMapStaticPackedV1 = packet.compactMapStaticPackedV1 === true;
            if (options.ackCapabilities) {
              send(socket, { type: "client_capabilities_ack", attachmentId: packet.attachmentId,
                accepted: { compactMapStaticV1 } });
            }
          }
          if (packet.type === "query_viewport" && options.sendMapOnQuery) {
            if (options.sendPackedMapOnQuery && compactMapStaticPackedV1) {
              send(socket, { type: "map_static", mapName: "Test Map", widthCells: 1, heightCells: 1,
                cellEncoding: "palette-v2-packed", cellIdBits: 1, cellIdsPacked: "gA==",
                cellPalette: [["floor", 1]], cellProperties: [{ blocking: false, tags: [] }] });
            } else send(socket, compactMapStaticV1
              ? { type: "map_static", mapName: "Test Map", widthCells: 1, heightCells: 1,
                  cellEncoding: "palette-v1", cellPalette: [{ tile: "floor", blocking: false, tags: [] }], cellIds: [1] }
              : { type: "map_static", mapName: "Test Map", widthCells: 1, heightCells: 1,
                  cells: [{ x: 0, y: 0, tile: "floor", blocking: false, tags: [] }] });
            send(socket, { type: "viewport", mapName: "Test Map", cells: [], entities: [], status: {} });
          }
          if (options.sendTerrainMasks && packet.type === "terrain_mask_pull") {
            send(socket, { type: "terrain_mask_batch", attachmentId: packet.attachmentId, generation: packet.generation,
              selectionId: packet.selectionId, requestId: packet.requestId, viewportRevision: packet.viewportRevision,
              mapName: "World", catalogGeneration: 9, cursor: packet.cursor, nextCursor: 1, ackToken: "batch-ack",
              pages: [{ originX: 0, originY: 0, width: 8, height: 8, sha256: "c".repeat(64),
                data: "YWJj", terrainRefs: [[4, 5, "a".repeat(32)]] }] });
          }
          if (options.sendTerrainMasks && packet.type === "terrain_mask_credit") {
            send(socket, { type: "terrain_mask_page", attachmentId: packet.attachmentId, generation: packet.generation,
              selectionId: packet.selectionId, requestId: packet.requestId, viewportRevision: packet.viewportRevision,
              mapName: "World", catalogGeneration: 9, cursor: 1, done: true });
          }
          if (packet.type === "character_select") {
            characterSelected = true;
          }
          handleAiCommand(socket, packet, options);
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      closedConnectionCount += 1;
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    received,
    get connectionCount() { return connectionCount; },
    get closedConnectionCount() { return closedConnectionCount; },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function handleAiCommand(socket: net.Socket, packet: Record<string, unknown>, options: {
  recognizeProbe?: boolean;
  delayProbeResultMs?: number;
  selectionId?: string;
} = {}) {
  if (packet.type === "ping") {
    send(socket, { schemaVersion: 1, type: "pong", token: packet.token });
    return;
  }
  if (packet.type === "auth_key_probe") {
    const result = {
      schemaVersion: 1,
      type: "auth_key_probe_result",
      status: options.recognizeProbe ? "recognized" : "unknown",
      account: options.recognizeProbe ? "matt" : "",
      keyLabel: "device",
      fingerprint: String(packet.fingerprint ?? ""),
      message: options.recognizeProbe ? "Signing in." : "This device is not registered yet."
    };
    if (options.delayProbeResultMs) {
      setTimeout(() => send(socket, result), options.delayProbeResultMs);
    } else {
      send(socket, result);
    }
    if (options.recognizeProbe) {
      send(socket, { schemaVersion: 1, type: "auth_challenge", signingPayload: "auth_key_probe:unit-challenge" });
    }
    return;
  }
  if (packet.type === "auth_begin" || packet.type === "account_create_begin") {
    send(socket, { schemaVersion: 1, type: "auth_challenge", signingPayload: `${packet.type}:unit-challenge` });
    return;
  }
  if (packet.type === "auth_complete") {
    send(socket, { schemaVersion: 1, type: "auth_result", ok: true, account: "matt" });
    send(socket, {
      schemaVersion: 1,
      type: "character_list",
      characters: [{ name: "Matthew_mage", editable: true, active: false }],
      canCreate: true
    });
    return;
  }
  if (packet.type === "account_create_complete") {
    send(socket, { schemaVersion: 1, type: "account_create_result", ok: true, account: "newplayer" });
    return;
  }
  if (packet.type === "character_select") {
    send(socket, {
      schemaVersion: 1,
      type: "character_selected",
      character: String(packet.character ?? "Matthew_mage"),
      mapName: "Sordon's Castle",
      ...(options.selectionId ? { selectionId: options.selectionId } : {})
    });
    send(socket, { schemaVersion: 1, type: "viewport", mapName: "Sordon's Castle", width: 1, height: 1, tiles: [] });
  }
}

function send(socket: net.Socket, packet: Record<string, unknown>) {
  socket.write(`${JSON.stringify(packet)}\n`);
}

async function startCustomProtocolAiServer(): Promise<MockAiServer> {
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    send(socket, { schemaVersion: 1, type: "hello" });
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          const packet = JSON.parse(line) as Record<string, unknown>;
          received.push(packet);
          if (packet.type === "ping") {
            send(socket, { schemaVersion: 1, type: "pong", token: packet.token });
          } else if (packet.type === "login_begin") {
            send(socket, { schemaVersion: 1, type: "login_challenge", payload: "custom-protocol-challenge" });
          } else if (packet.type === "login_complete") {
            send(socket, { schemaVersion: 1, type: "login_result", ok: true, account: "player" });
            send(socket, { schemaVersion: 1, type: "hero_list", characters: [{ name: "Ada" }] });
          } else if (packet.type === "hero_select") {
            send(socket, { schemaVersion: 1, type: "hero_selected", character: String(packet.character ?? "Ada"), mapName: "Test Map" });
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    received,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(20);
  }
  throw new Error(message);
}

function hasReadyBrowserSession(packets: Array<Record<string, unknown>>) {
  return packets.some((packet) => packet.type === "session_ready" || (packet.type === "session_state" && packet.state === "ready"));
}

async function waitForStatusState(port: number, token: string, state: string) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__incarnate/status`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (response.ok) {
        const payload = await response.json() as Record<string, unknown>;
        if (payload.state === state) {
          return;
        }
      }
    } catch (_error) {
      // A closing bridge may stop accepting status requests between retries.
    }
    await delay(10);
  }
  throw new Error(`Timed out waiting for browser bridge state ${state}.`);
}

async function delay(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
