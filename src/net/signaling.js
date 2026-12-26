/**
 * Dual-transport signaling & scalable star-topology WebRTC manager.
 *
 * Automatically chooses:
 *   1. 'ws'     — Local Node.js Express + WebSocket signaling server (LAN / Termux)
 *   2. 'peerjs' — Serverless PeerJS cloud signaling (for static hosts like Netlify)
 *
 * Both transports expose the exact same event callbacks to Hub & Camera views,
 * allowing N concurrent phone cameras to join or leave dynamically.
 */
import Peer from 'peerjs';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export function getWsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function normalizeRoomId(roomId) {
  return String(roomId || 'MS-DEMO').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
}

export function getHubPeerId(roomId) {
  const clean = normalizeRoomId(roomId).toLowerCase().replace(/[^a-z0-9]/g, '');
  return `meshsync3d-hub-${clean}`;
}

/**
 * Probe whether a local Node.js MeshSync signaling backend is reachable on this origin.
 * Skips the request on known static hosts (e.g. *.netlify.app) to avoid console 404s.
 */
export async function detectLocalBackend() {
  const host = location.hostname || '';
  if (
    host.endsWith('.netlify.app') ||
    host.endsWith('.github.io') ||
    host.endsWith('.vercel.app') ||
    host.endsWith('.pages.dev')
  ) {
    return false;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch('/api/health', { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return false;
    const data = await res.json();
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  }
}

export class SignalingClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.transport = null; // 'ws' | 'peerjs'
    this.ws = null;
    this.peer = null;
    this.role = null;
    this.roomId = null;
    this.clientId = null;
    this.hubId = null;
    this.connected = false;
    this.closedManually = false;
    this.reconnectTimer = null;
    this.peers = new Map(); // remoteId -> RTCPeerConnection (ws mode)
    this.peerConns = new Map(); // cameraId -> { conn, call, label } (peerjs hub mode)
    this.hubDataConn = null; // DataConnection (peerjs camera mode)
    this.hubMediaCall = null; // MediaConnection (peerjs camera mode)
    this.localStream = null;
    this.nextCamIndex = 1;
  }

  async connect({ role, roomId, label, meta, create = false, forceTransport = null }) {
    this.closedManually = false;
    this.role = role;
    this.roomId = normalizeRoomId(roomId);
    this.label = label;
    this.meta = meta;
    this.shouldCreate = create;

    const useLocal =
      forceTransport === 'ws'
        ? true
        : forceTransport === 'peerjs'
        ? false
        : await detectLocalBackend();

    this.transport = useLocal ? 'ws' : 'peerjs';
    this.handlers.onTransport?.(this.transport);

    if (this.transport === 'ws') {
      this._connectWs();
    } else {
      this._connectPeerJs();
    }
  }

  // ==================== Serverless PeerJS Mode (Netlify / Static HTTPS) ====================
  _connectPeerJs() {
    const isHub = this.role === 'hub';
    const myPeerId = isHub ? getHubPeerId(this.roomId) : undefined;

    const peer = new Peer(myPeerId, {
      config: { iceServers: ICE_SERVERS },
      debug: 0,
    });
    this.peer = peer;

    peer.on('open', (id) => {
      this.connected = true;
      this.clientId = id;
      this.handlers.onConnectionChange?.('connected');

      if (isHub) {
        this.hubId = id;
        this.handlers.onJoined?.({
          type: 'joined',
          clientId: id,
          role: 'hub',
          roomId: this.roomId,
          transport: 'peerjs',
        });
      } else {
        this._connectCameraToPeerHub();
      }
    });

    if (isHub) {
      peer.on('connection', (conn) => {
        const camId = conn.peer;
        const entry = this.peerConns.get(camId) || {
          conn,
          call: null,
          label: `CAM-${String(this.nextCamIndex++).padStart(2, '0')}`,
          announced: false,
        };
        entry.conn = conn;
        this.peerConns.set(camId, entry);

        conn.on('data', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'hello') {
            if (msg.label) entry.label = msg.label;
            if (!entry.announced) {
              entry.announced = true;
              this.handlers.onCameraJoined?.({
                cameraId: camId,
                label: entry.label,
                meta: msg.meta || {},
              });
            }
            conn.send({
              type: 'welcome',
              cameraId: camId,
              label: entry.label,
              roomId: this.roomId,
            });
          } else if (msg.type === 'pose-update') {
            this.handlers.onPoseUpdate?.({
              cameraId: camId,
              pose: msg.pose,
              meta: msg.meta,
              timestamp: msg.timestamp || Date.now(),
            });
          } else if (msg.type === 'calibration-pulse') {
            this.handlers.onCalibrationPulse?.({
              cameraId: camId,
              pose: msg.pose,
              timestamp: Date.now(),
            });
          }
        });

        conn.on('close', () => {
          this._removePeerCamera(camId);
        });
        conn.on('error', () => {
          this._removePeerCamera(camId);
        });
      });

      peer.on('call', (call) => {
        const camId = call.peer;
        const entry = this.peerConns.get(camId) || {
          conn: null,
          call,
          label: call.metadata?.label || `CAM-${String(this.nextCamIndex++).padStart(2, '0')}`,
          announced: false,
        };
        entry.call = call;
        if (!entry.announced) {
          entry.announced = true;
          this.handlers.onCameraJoined?.({
            cameraId: camId,
            label: entry.label,
            meta: call.metadata || {},
          });
        }
        this.peerConns.set(camId, entry);

        // Answer receive-only
        call.answer();
        call.on('stream', (remoteStream) => {
          this.handlers.onRemoteStream?.(camId, remoteStream);
          this.handlers.onPeerState?.(camId, 'connected');
        });
        call.on('close', () => {
          if (entry.conn && entry.conn.open) return;
          this._removePeerCamera(camId);
        });
      });
    }

    peer.on('error', (err) => {
      if (isHub && err.type === 'unavailable-id' && !this.closedManually) {
        // Generate a fresh room code if another Hub holds this code
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
        this.roomId = `MS-${code}`;
        peer.destroy();
        this._connectPeerJs();
        return;
      }
      this.handlers.onConnectionChange?.('error');
      this.handlers.onError?.(err.message || err.type || 'PeerJS signaling error');
    });

    peer.on('disconnected', () => {
      this.connected = false;
      this.handlers.onConnectionChange?.('disconnected');
      if (!this.closedManually && !peer.destroyed) {
        this.reconnectTimer = setTimeout(() => {
          if (!this.closedManually && !peer.destroyed) {
            peer.reconnect();
          }
        }, 2500);
      }
    });
  }

  _removePeerCamera(camId) {
    const entry = this.peerConns.get(camId);
    if (!entry) return;
    try {
      entry.call?.close();
    } catch {
      // ignore
    }
    try {
      entry.conn?.close();
    } catch {
      // ignore
    }
    this.peerConns.delete(camId);
    this.handlers.onCameraLeft?.({ cameraId: camId });
  }

  _connectCameraToPeerHub() {
    if (!this.peer || this.peer.destroyed) return;
    const hubPeerId = getHubPeerId(this.roomId);
    this.hubId = hubPeerId;

    const conn = this.peer.connect(hubPeerId, { reliable: true });
    this.hubDataConn = conn;

    conn.on('open', () => {
      conn.send({
        type: 'hello',
        label: this.label,
        meta: this.meta || {},
      });
      if (this.localStream) {
        this._callPeerHubWithStream();
      }
    });

    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'welcome') {
        this.handlers.onJoined?.({
          type: 'joined',
          clientId: this.clientId,
          role: 'camera',
          label: msg.label,
          roomId: msg.roomId || this.roomId,
          hubId: hubPeerId,
          transport: 'peerjs',
        });
      } else if (msg.type === 'calibration-pulse') {
        this.handlers.onCalibrationPulse?.(msg);
      }
    });

    conn.on('close', () => {
      if (!this.closedManually) {
        this.handlers.onHubDisconnected?.({ roomId: this.roomId });
      }
    });
  }

  _callPeerHubWithStream() {
    if (!this.peer || !this.hubId || !this.localStream) return;
    try {
      this.hubMediaCall?.close();
    } catch {
      // ignore
    }
    const call = this.peer.call(this.hubId, this.localStream, {
      metadata: { label: this.label, ...(this.meta || {}) },
    });
    this.hubMediaCall = call;
    if (call) {
      call.on('close', () => {
        this.handlers.onPeerState?.(this.hubId, 'disconnected');
      });
      this.handlers.onPeerState?.(this.hubId, 'connected');
    }
  }

  // ==================== Local Node.js WebSocket Mode ====================
  _connectWs() {
    const url = getWsUrl();
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.connected = true;
      this.send({
        type: this.shouldCreate ? 'create-room' : 'join',
        role: this.role,
        roomId: this.roomId || undefined,
        label: this.label,
        meta: this.meta,
      });
      this.handlers.onConnectionChange?.('connected');
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      switch (msg.type) {
        case 'joined':
          this.clientId = msg.clientId;
          this.roomId = msg.roomId;
          this.hubId = msg.hubId || null;
          this.handlers.onJoined?.({ ...msg, transport: 'ws' });
          if (this.role === 'camera' && this.localStream && msg.hubId) {
            await this.initiateCameraOffer(msg.hubId);
          }
          break;

        case 'room-state':
          this.handlers.onRoomState?.(msg);
          break;

        case 'camera-joined':
          this.handlers.onCameraJoined?.(msg);
          break;

        case 'camera-left':
          this.closePeer(msg.cameraId);
          this.handlers.onCameraLeft?.(msg);
          break;

        case 'hub-disconnected':
          this.closeAllPeers();
          this.handlers.onHubDisconnected?.(msg);
          break;

        case 'pose-update':
          this.handlers.onPoseUpdate?.(msg);
          break;

        case 'calibration-pulse':
          this.handlers.onCalibrationPulse?.(msg);
          break;

        case 'webrtc-offer':
          if (this.role === 'hub') {
            await this.handleOfferOnHub(msg.fromId, msg.sdp);
          }
          break;

        case 'webrtc-answer':
          if (this.role === 'camera') {
            const pc = this.peers.get(msg.fromId || 'hub');
            if (pc) {
              await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            }
          }
          break;

        case 'webrtc-ice': {
          const key = this.role === 'hub' ? msg.fromId : msg.fromId || 'hub';
          const pc =
            this.peers.get(key) ||
            (this.role === 'camera' ? this.peers.values().next().value : null);
          if (pc && msg.candidate) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
            } catch {
              // ignore late ICE
            }
          }
          break;
        }

        default:
          break;
      }
    };

    ws.onclose = () => {
      this.connected = false;
      this.handlers.onConnectionChange?.('disconnected');
      if (!this.closedManually) {
        this.reconnectTimer = setTimeout(() => {
          this._connectWs();
        }, 2500);
      }
    };

    ws.onerror = () => {
      this.handlers.onConnectionChange?.('error');
    };
  }

  send(payload) {
    if (this.transport === 'ws') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
      }
    } else if (this.transport === 'peerjs') {
      if (this.role === 'camera' && this.hubDataConn?.open) {
        this.hubDataConn.send(payload);
      } else if (this.role === 'hub') {
        for (const entry of this.peerConns.values()) {
          if (entry.conn?.open) entry.conn.send(payload);
        }
      }
    }
  }

  setLocalStream(stream) {
    this.localStream = stream;
    if (this.transport === 'peerjs') {
      if (this.role === 'camera' && this.connected && this.hubId) {
        this._callPeerHubWithStream();
      }
    } else if (this.transport === 'ws') {
      if (this.role === 'camera' && this.connected && this.hubId) {
        this.initiateCameraOffer(this.hubId);
      }
    }
  }

  async initiateCameraOffer(hubId) {
    const peerKey = hubId || 'hub';
    this.closePeer(peerKey);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers.set(peerKey, pc);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.send({ type: 'webrtc-ice', candidate: e.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      this.handlers.onPeerState?.(peerKey, pc.connectionState);
    };

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.send({ type: 'webrtc-offer', sdp: pc.localDescription });
  }

  async handleOfferOnHub(cameraId, sdp) {
    this.closePeer(cameraId);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.peers.set(cameraId, pc);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.send({ type: 'webrtc-ice', targetId: cameraId, candidate: e.candidate });
      }
    };

    pc.ontrack = (e) => {
      const stream = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
      this.handlers.onRemoteStream?.(cameraId, stream);
    };

    pc.onconnectionstatechange = () => {
      this.handlers.onPeerState?.(cameraId, pc.connectionState);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.send({ type: 'webrtc-answer', targetId: cameraId, sdp: pc.localDescription });
  }

  sendPose(pose, meta) {
    this.send({
      type: 'pose-update',
      pose,
      meta,
      timestamp: Date.now(),
    });
  }

  sendCalibrationPulse(payload = {}) {
    this.send({ type: 'calibration-pulse', ...payload });
  }

  closePeer(id) {
    const pc = this.peers.get(id);
    if (pc) {
      try {
        pc.close();
      } catch {
        // ignore
      }
      this.peers.delete(id);
    }
  }

  closeAllPeers() {
    for (const id of Array.from(this.peers.keys())) {
      this.closePeer(id);
    }
    for (const id of Array.from(this.peerConns.keys())) {
      this._removePeerCamera(id);
    }
  }

  disconnect() {
    this.closedManually = true;
    clearTimeout(this.reconnectTimer);
    this.closeAllPeers();
    try {
      this.hubMediaCall?.close();
    } catch {
      // ignore
    }
    try {
      this.hubDataConn?.close();
    } catch {
      // ignore
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // ignore
      }
      this.peer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
  }
}
