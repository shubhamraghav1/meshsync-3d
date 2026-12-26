import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { ensureTlsCert, getLanAddresses } from './certs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const CERT_DIR = path.join(ROOT_DIR, '.certs');

const HTTP_PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const DISABLE_HTTPS = process.env.DISABLE_HTTPS === '1';

const app = express();
app.use(express.json({ limit: '1mb' }));

/**
 * In-memory room registry:
 * roomId -> {
 *   id: string,
 *   createdAt: number,
 *   hub: WebSocket | null,
 *   hubId: string | null,
 *   cameras: Map<clientId, { ws, id, label, joinedAt, pose, meta }>
 * }
 */
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  return `MS-${code}`;
}

function getOrCreateRoom(roomId) {
  const normalized = (roomId || generateRoomCode()).toUpperCase().trim().slice(0, 16);
  if (!rooms.has(normalized)) {
    rooms.set(normalized, {
      id: normalized,
      createdAt: Date.now(),
      hub: null,
      hubId: null,
      cameras: new Map(),
      nextCamIndex: 1,
    });
  }
  return rooms.get(normalized);
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoomState(room) {
  const cameraList = Array.from(room.cameras.values()).map((c) => ({
    id: c.id,
    label: c.label,
    joinedAt: c.joinedAt,
    pose: c.pose,
    meta: c.meta,
  }));
  const payload = {
    type: 'room-state',
    roomId: room.id,
    hasHub: Boolean(room.hub && room.hub.readyState === 1),
    cameraCount: cameraList.length,
    cameras: cameraList,
  };
  safeSend(room.hub, payload);
  for (const cam of room.cameras.values()) {
    safeSend(cam.ws, {
      type: 'room-state',
      roomId: room.id,
      hasHub: payload.hasHub,
      cameraCount: payload.cameraCount,
    });
  }
}

function attachWebSocket(server, label) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    const clientId = crypto.randomUUID().slice(0, 8);
    let currentRoom = null;
    let role = null;

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (msg.type) {
        case 'create-room':
        case 'join': {
          const requestedRoom = msg.type === 'create-room' ? msg.roomId || generateRoomCode() : msg.roomId;
          if (!requestedRoom) {
            safeSend(ws, { type: 'error', message: 'Missing roomId' });
            return;
          }

          // Leave any prior room cleanly
          if (currentRoom) {
            cleanupClient(currentRoom, role, clientId);
          }

          role = msg.role === 'hub' ? 'hub' : 'camera';
          currentRoom = getOrCreateRoom(requestedRoom);

          if (role === 'hub') {
            if (currentRoom.hub && currentRoom.hub !== ws && currentRoom.hub.readyState === 1) {
              safeSend(currentRoom.hub, { type: 'hub-replaced' });
            }
            currentRoom.hub = ws;
            currentRoom.hubId = clientId;
            safeSend(ws, {
              type: 'joined',
              clientId,
              role: 'hub',
              roomId: currentRoom.id,
            });
            broadcastRoomState(currentRoom);
          } else {
            const camNumber = currentRoom.nextCamIndex++;
            const camLabel = msg.label?.trim() || `CAM-${String(camNumber).padStart(2, '0')}`;
            currentRoom.cameras.set(clientId, {
              ws,
              id: clientId,
              label: camLabel,
              joinedAt: Date.now(),
              pose: null,
              meta: msg.meta || {},
            });
            safeSend(ws, {
              type: 'joined',
              clientId,
              role: 'camera',
              label: camLabel,
              roomId: currentRoom.id,
              hubId: currentRoom.hubId,
            });
            safeSend(currentRoom.hub, {
              type: 'camera-joined',
              cameraId: clientId,
              label: camLabel,
              meta: msg.meta || {},
            });
            broadcastRoomState(currentRoom);
          }
          break;
        }

        case 'webrtc-offer':
        case 'webrtc-answer':
        case 'webrtc-ice': {
          if (!currentRoom) return;
          const targetId = msg.targetId;
          if (role === 'hub' && targetId) {
            const cam = currentRoom.cameras.get(targetId);
            if (cam) {
              safeSend(cam.ws, { ...msg, fromId: clientId });
            }
          } else if (role === 'camera' && currentRoom.hub) {
            safeSend(currentRoom.hub, { ...msg, fromId: clientId });
          }
          break;
        }

        case 'pose-update': {
          if (!currentRoom || role !== 'camera') return;
          const cam = currentRoom.cameras.get(clientId);
          if (!cam) return;
          cam.pose = msg.pose;
          if (msg.meta) {
            cam.meta = { ...cam.meta, ...msg.meta };
          }
          safeSend(currentRoom.hub, {
            type: 'pose-update',
            cameraId: clientId,
            pose: msg.pose,
            meta: cam.meta,
            timestamp: msg.timestamp || Date.now(),
          });
          break;
        }

        case 'calibration-pulse': {
          if (!currentRoom) return;
          if (role === 'hub') {
            for (const cam of currentRoom.cameras.values()) {
              safeSend(cam.ws, {
                type: 'calibration-pulse',
                markerSizeCm: msg.markerSizeCm,
                timestamp: Date.now(),
              });
            }
          } else if (role === 'camera') {
            safeSend(currentRoom.hub, {
              type: 'calibration-pulse',
              cameraId: clientId,
              pose: msg.pose,
              timestamp: Date.now(),
            });
          }
          break;
        }

        case 'ping': {
          safeSend(ws, { type: 'pong', ts: msg.ts, serverTs: Date.now() });
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      if (currentRoom) {
        cleanupClient(currentRoom, role, clientId);
      }
    });

    ws.on('error', () => {
      if (currentRoom) {
        cleanupClient(currentRoom, role, clientId);
      }
    });
  });

  const interval = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20000);

  wss.on('close', () => clearInterval(interval));
  console.log(`[MeshSync] WebSocket signaling attached (${label}) on /ws`);
}

function cleanupClient(room, role, clientId) {
  if (role === 'hub' && room.hubId === clientId) {
    room.hub = null;
    room.hubId = null;
    for (const cam of room.cameras.values()) {
      safeSend(cam.ws, { type: 'hub-disconnected', roomId: room.id });
    }
  } else if (role === 'camera' && room.cameras.has(clientId)) {
    room.cameras.delete(clientId);
    safeSend(room.hub, { type: 'camera-left', cameraId: clientId });
    broadcastRoomState(room);
  }

  // Garbage collect empty rooms older than 10 minutes
  if (!room.hub && room.cameras.size === 0 && Date.now() - room.createdAt > 10 * 60 * 1000) {
    rooms.delete(room.id);
  }
}

let httpsEnabled = false;

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    rooms: rooms.size,
    httpsEnabled,
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.get('/api/network-info', (_req, res) => {
  const lan = getLanAddresses();
  const primaryIp = lan[0]?.address || '127.0.0.1';
  const httpUrl = `http://${primaryIp}:${HTTP_PORT}`;
  const httpsUrl = httpsEnabled ? `https://${primaryIp}:${HTTPS_PORT}` : null;
  res.json({
    lan,
    primaryIp,
    httpPort: HTTP_PORT,
    httpsPort: httpsEnabled ? HTTPS_PORT : null,
    httpUrl,
    httpsUrl,
    recommendedCameraUrl: httpsUrl || httpUrl,
    rooms: Array.from(rooms.values()).map((r) => ({
      id: r.id,
      hasHub: Boolean(r.hub && r.hub.readyState === 1),
      cameraCount: r.cameras.size,
    })),
  });
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 512);
  if (!text) {
    return res.status(400).json({ error: 'Missing text query parameter' });
  }
  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0b0e11',
        light: '#ffffff',
      },
    });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Serve built PWA static bundle when available
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) {
      return next();
    }
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

const httpServer = http.createServer(app);
attachWebSocket(httpServer, 'HTTP');
httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  const lan = getLanAddresses();
  console.log(`\n[MeshSync 3D] HTTP Server listening on:`);
  console.log(`  Local:   http://localhost:${HTTP_PORT}`);
  for (const entry of lan) {
    console.log(`  Network: http://${entry.address}:${HTTP_PORT} (${entry.interface})`);
  }
});

if (!DISABLE_HTTPS) {
  const creds = ensureTlsCert(CERT_DIR);
  if (creds) {
    httpsEnabled = true;
    const httpsServer = https.createServer({ key: creds.key, cert: creds.cert }, app);
    attachWebSocket(httpsServer, 'HTTPS');
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      const lan = getLanAddresses();
      console.log(`\n[MeshSync 3D] HTTPS Server listening (required for mobile camera/IMU on LAN):`);
      console.log(`  Local:   https://localhost:${HTTPS_PORT}`);
      for (const entry of lan) {
        console.log(`  Network: https://${entry.address}:${HTTPS_PORT} (${entry.interface})`);
      }
      console.log(
        `\nTip: On phones joining over LAN, open the HTTPS URL (accept the local certificate prompt once)\n     so camera streaming and orientation sensors work cleanly.\n`
      );
    });
  }
}
