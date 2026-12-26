/**
 * Mobile Camera Node PWA View (`/#/camera?room=MS-XXXX`).
 *
 * Captures rear camera video via getUserMedia, reads IMU orientation sensors
 * (with iOS 13+ permission prompt support), runs real-time local ArUco marker
 * detection to estimate 6-DoF pose relative to the scene origin, streams video
 * to the Hub over WebRTC, and reports pose telemetry over WebSocket.
 */
import { createIcons, Camera, Compass, RefreshCw, LogOut, Crosshair, Zap } from 'lucide';
import { SignalingClient } from '../net/signaling.js';
import { deviceOrientationToEulerYXZ } from '../engine/math3d.js';
import { detectMarkers } from '../engine/arucoDetector.js';

function getRoomFromHash() {
  const hash = location.hash || '';
  const qIdx = hash.indexOf('?');
  if (qIdx === -1) return '';
  const params = new URLSearchParams(hash.slice(qIdx + 1));
  return (params.get('room') || '').toUpperCase().trim();
}

export function mountCameraView(container, navigate, toast) {
  const initialRoom = getRoomFromHash() || 'MS-DEMO';
  let signaling = null;
  let stream = null;
  let facingMode = 'environment';
  let resolution = '640x480';
  let torchOn = false;
  let markerSizeCm = 22;
  let assignedLabel = 'CAM-??';
  let roomId = initialRoom;
  let imuEuler = { yaw: 0, pitch: 0, roll: 0 };
  let imuActive = false;
  let lastMarkerPose = null;
  let detectTimer = null;
  let telemetryTimer = null;
  let animId = 0;

  const workCanvas = document.createElement('canvas');
  workCanvas.width = 160;
  workCanvas.height = 120;
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });

  container.innerHTML = `
    <div class="cam-node-shell" id="cam-shell">
      <video id="cam-video" class="cam-node-video" autoplay playsinline muted></video>
      <canvas id="cam-overlay" class="cam-node-overlay"></canvas>

      <div class="cam-join-screen" id="cam-join-screen">
        <div style="display:flex;align-items:center;gap:10px;">
          <svg viewBox="0 0 128 128" width="28" height="28" fill="none">
            <rect width="128" height="128" rx="28" fill="#171d25"/>
            <polygon points="64,22 100,43 100,85 64,106 28,85 28,43" stroke="#f0a43b" stroke-width="4" stroke-linejoin="round"/>
            <circle cx="64" cy="64" r="6" fill="#38bdf8"/>
          </svg>
          <div>
            <h1>Join as Camera Node</h1>
            <p>Stream video &amp; orientation to the MeshSync 3D Hub</p>
          </div>
        </div>

        <div class="control-row">
          <label class="control-head" for="join-room-input">Room Code</label>
          <input id="join-room-input" class="text-input mono" value="${initialRoom}" placeholder="MS-XXXX" maxlength="16" />
        </div>

        <div class="control-row">
          <label class="control-head" for="join-label-input">Camera Label (optional)</label>
          <input id="join-label-input" class="text-input" placeholder="e.g. Left Tripod / CAM-01" maxlength="20" />
        </div>

        <div class="control-row">
          <label class="control-head" for="join-res-select">Stream Resolution</label>
          <select id="join-res-select" class="select-input">
            <option value="640x480" selected>640 × 480 (Low latency, recommended)</option>
            <option value="1280x720">1280 × 720 (High detail)</option>
          </select>
        </div>

        <div class="info-note">
          Place the <strong>ArUco Calibration Marker</strong> in view of all cameras so the Hub can automatically lock each phone's distance &amp; angle.
        </div>

        <div id="join-error" style="color:var(--accent-rose);font-size:12px;display:none;"></div>

        <button class="btn btn-primary" id="btn-start-camera" style="height:40px;font-size:13px;">
          <i data-lucide="camera" style="width:16px;height:16px;"></i>
          Start Camera &amp; Join Hub
        </button>
        <button class="btn" id="btn-back-hub">Back to Hub Console</button>
      </div>

      <div class="cam-hud-top" id="cam-hud-top" style="display:none;">
        <div class="room-chip" style="background:rgba(11,14,17,0.78);">
          <span class="status-dot warn" id="cam-conn-dot"></span>
          <strong id="cam-label-badge">${assignedLabel}</strong>
          <span id="cam-room-badge">${roomId}</span>
        </div>
        <div class="room-chip" style="background:rgba(11,14,17,0.78);" id="cam-lock-chip">
          <i data-lucide="crosshair" style="width:13px;height:13px;"></i>
          <span id="cam-lock-text">Searching Marker</span>
        </div>
      </div>

      <div class="cam-hud-bottom" id="cam-hud-bottom" style="display:none;">
        <div class="cam-actions-row">
          <button class="btn" id="btn-switch-cam" title="Switch front/rear camera">
            <i data-lucide="refresh-cw" style="width:14px;height:14px;"></i> Flip
          </button>
          <button class="btn" id="btn-torch" title="Toggle flash torch">
            <i data-lucide="zap" style="width:14px;height:14px;"></i> Torch
          </button>
          <button class="btn btn-cyan" id="btn-pulse" title="Send immediate pose sync">
            <i data-lucide="compass" style="width:14px;height:14px;"></i> Sync
          </button>
          <button class="btn btn-danger" id="btn-leave-cam">
            <i data-lucide="log-out" style="width:14px;height:14px;"></i> Leave
          </button>
        </div>
        <div class="cam-telemetry-bar">
          <div class="cam-tel-item">
            <span>Yaw</span>
            <strong id="tel-yaw">0°</strong>
          </div>
          <div class="cam-tel-item">
            <span>Pitch</span>
            <strong id="tel-pitch">0°</strong>
          </div>
          <div class="cam-tel-item">
            <span>Roll</span>
            <strong id="tel-roll">0°</strong>
          </div>
          <div class="cam-tel-item">
            <span>Dist</span>
            <strong id="tel-dist">—</strong>
          </div>
        </div>
      </div>
    </div>
  `;

  createIcons({ icons: { Camera, Compass, RefreshCw, LogOut, Crosshair, Zap }, root: container });

  const video = container.querySelector('#cam-video');
  const overlay = container.querySelector('#cam-overlay');
  const oCtx = overlay.getContext('2d');
  const joinScreen = container.querySelector('#cam-join-screen');
  const hudTop = container.querySelector('#cam-hud-top');
  const hudBottom = container.querySelector('#cam-hud-bottom');
  const joinError = container.querySelector('#join-error');

  function showError(msg) {
    joinError.textContent = msg;
    joinError.style.display = 'block';
  }

  function onDeviceOrientation(event) {
    if (event.alpha == null && event.beta == null && event.gamma == null) return;
    imuActive = true;
    const screenAngle = screen.orientation?.angle || window.orientation || 0;
    imuEuler = deviceOrientationToEulerYXZ(
      event.alpha || 0,
      event.beta ?? 90,
      event.gamma || 0,
      screenAngle
    );
  }

  async function requestImuPermission() {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res === 'granted') {
          window.addEventListener('deviceorientation', onDeviceOrientation, true);
        }
      } catch {
        // User declined or unsupported
      }
    } else if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
      window.addEventListener('deviceorientation', onDeviceOrientation, true);
    }
  }

  async function startCameraStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Camera API unavailable. On phones over LAN, open the HTTPS URL (accept the local certificate prompt once).'
      );
    }
    const [w, h] = resolution.split('x').map(Number);
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
    }
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: w },
        height: { ideal: h },
      },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
  }

  function resizeOverlay() {
    const rect = container.getBoundingClientRect();
    overlay.width = rect.width;
    overlay.height = rect.height;
  }

  function startDetectionLoop() {
    let lastDets = [];
    detectTimer = setInterval(() => {
      if (!video || video.readyState < 2) return;
      workCtx.drawImage(video, 0, 0, workCanvas.width, workCanvas.height);
      const imageData = workCtx.getImageData(0, 0, workCanvas.width, workCanvas.height);
      const dets = detectMarkers(imageData, {
        fovDeg: 58,
        markerSizeMeters: markerSizeCm / 100,
      });
      lastDets = dets;

      const lockChip = container.querySelector('#cam-lock-text');
      const telDist = container.querySelector('#tel-dist');
      if (dets.length > 0 && dets[0].pose) {
        lastMarkerPose = {
          markerId: dets[0].id,
          ...dets[0].pose,
          timestamp: Date.now(),
        };
        if (lockChip) lockChip.textContent = `Marker #${dets[0].id} Locked`;
        if (telDist) telDist.textContent = `${dets[0].pose.distance.toFixed(2)}m`;
      } else {
        if (lockChip) lockChip.textContent = imuActive ? 'IMU Active' : 'No Marker';
        if (telDist) telDist.textContent = lastMarkerPose ? `${lastMarkerPose.distance.toFixed(2)}m*` : '—';
      }
    }, 200);

    function drawHud() {
      animId = requestAnimationFrame(drawHud);
      if (overlay.width !== container.clientWidth || overlay.height !== container.clientHeight) {
        resizeOverlay();
      }
      oCtx.clearRect(0, 0, overlay.width, overlay.height);

      // Subtle center reticle
      const cx = overlay.width * 0.5;
      const cy = overlay.height * 0.5;
      oCtx.strokeStyle = 'rgba(255,255,255,0.28)';
      oCtx.lineWidth = 1;
      oCtx.beginPath();
      oCtx.moveTo(cx - 12, cy);
      oCtx.lineTo(cx + 12, cy);
      oCtx.moveTo(cx, cy - 12);
      oCtx.lineTo(cx, cy + 12);
      oCtx.stroke();

      // Draw detected ArUco quad
      if (lastDets.length > 0) {
        const sx = overlay.width / workCanvas.width;
        const sy = overlay.height / workCanvas.height;
        for (const det of lastDets) {
          oCtx.strokeStyle = '#34d399';
          oCtx.lineWidth = 3;
          oCtx.beginPath();
          oCtx.moveTo(det.corners[0].x * sx, det.corners[0].y * sy);
          for (let i = 1; i < 4; i++) {
            oCtx.lineTo(det.corners[i].x * sx, det.corners[i].y * sy);
          }
          oCtx.closePath();
          oCtx.stroke();

          oCtx.fillStyle = '#34d399';
          oCtx.font = '600 13px "JetBrains Mono", monospace';
          const label = det.pose ? `ID ${det.id} · ${det.pose.distance.toFixed(2)}m` : `ID ${det.id}`;
          oCtx.fillText(label, det.corners[0].x * sx, det.corners[0].y * sy - 8);
        }
      }

      const yawEl = container.querySelector('#tel-yaw');
      const pitchEl = container.querySelector('#tel-pitch');
      const rollEl = container.querySelector('#tel-roll');
      if (yawEl) yawEl.textContent = `${Math.round(imuEuler.yaw)}°`;
      if (pitchEl) pitchEl.textContent = `${Math.round(imuEuler.pitch)}°`;
      if (rollEl) rollEl.textContent = `${Math.round(imuEuler.roll)}°`;
    }
    drawHud();
  }

  function startTelemetryLoop() {
    telemetryTimer = setInterval(() => {
      if (!signaling || !signaling.connected) return;
      const freshMarker = lastMarkerPose && Date.now() - lastMarkerPose.timestamp < 1500;
      const pose = {
        imu: imuActive ? imuEuler : null,
        marker: freshMarker ? lastMarkerPose : null,
        fov: 58,
      };
      signaling.sendPose(pose, {
        resolution,
        imuActive,
        markerLocked: freshMarker,
        facingMode,
      });
    }, 90);
  }

  async function joinNow() {
    joinError.style.display = 'none';
    const roomInput = container.querySelector('#join-room-input').value.toUpperCase().trim();
    const labelInput = container.querySelector('#join-label-input').value.trim();
    resolution = container.querySelector('#join-res-select').value;

    if (!roomInput) {
      showError('Please enter a Room Code shown on the Hub screen.');
      return;
    }
    roomId = roomInput;

    try {
      await requestImuPermission();
      await startCameraStream();
    } catch (err) {
      showError(err.message || 'Could not access camera. Please allow camera permission.');
      return;
    }

    joinScreen.style.display = 'none';
    hudTop.style.display = 'flex';
    hudBottom.style.display = 'flex';
    container.querySelector('#cam-room-badge').textContent = roomId;

    signaling = new SignalingClient({
      onConnectionChange: (state) => {
        const dot = container.querySelector('#cam-conn-dot');
        if (!dot) return;
        dot.className = `status-dot ${state === 'connected' ? 'ok' : state === 'error' ? 'err' : 'warn'}`;
      },
      onJoined: (msg) => {
        assignedLabel = msg.label || 'CAM';
        container.querySelector('#cam-label-badge').textContent = assignedLabel;
        signaling.setLocalStream(stream);
        toast(`Joined room ${msg.roomId} as ${assignedLabel}`);
      },
      onPeerState: (_id, state) => {
        if (state === 'connected') toast('Live video linked to Hub');
      },
      onCalibrationPulse: (msg) => {
        if (msg.markerSizeCm) markerSizeCm = Number(msg.markerSizeCm);
        toast('Calibration pulse received');
      },
      onHubDisconnected: () => {
        toast('Hub disconnected — waiting to reconnect');
      },
    });

    signaling.connect({
      role: 'camera',
      roomId,
      label: labelInput || undefined,
      meta: { resolution, facingMode },
    });

    resizeOverlay();
    startDetectionLoop();
    startTelemetryLoop();
  }

  container.querySelector('#btn-start-camera').addEventListener('click', joinNow);
  container.querySelector('#btn-back-hub').addEventListener('click', () => navigate('/'));

  container.querySelector('#btn-switch-cam').addEventListener('click', async () => {
    facingMode = facingMode === 'environment' ? 'user' : 'environment';
    try {
      await startCameraStream();
      if (signaling) signaling.setLocalStream(stream);
    } catch (err) {
      toast(err.message || 'Could not switch camera');
    }
  });

  container.querySelector('#btn-torch').addEventListener('click', async () => {
    const track = stream?.getVideoTracks?.()[0];
    const caps = track?.getCapabilities?.();
    if (!caps || !caps.torch) {
      toast('Torch not supported on this device/browser');
      return;
    }
    torchOn = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: torchOn }] });
    } catch {
      toast('Could not toggle torch');
    }
  });

  container.querySelector('#btn-pulse').addEventListener('click', () => {
    if (!signaling) return;
    signaling.sendCalibrationPulse({
      pose: {
        imu: imuActive ? imuEuler : null,
        marker: lastMarkerPose,
        fov: 58,
      },
    });
    toast('Pose sync sent to Hub');
  });

  container.querySelector('#btn-leave-cam').addEventListener('click', () => {
    navigate('/');
  });

  return () => {
    cancelAnimationFrame(animId);
    clearInterval(detectTimer);
    clearInterval(telemetryTimer);
    window.removeEventListener('deviceorientation', onDeviceOrientation, true);
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    if (signaling) {
      signaling.disconnect();
      signaling = null;
    }
  };
}
