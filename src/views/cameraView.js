/**
 * Mobile Camera Node PWA View (`/#/camera?room=MS-XXXX`).
 *
 * Flow:
 *   1. Join room & start rear camera + IMU sensors.
 *   2. Guided Marker Distance Calibration Step: align Origin Marker ID 0 inside
 *      the viewfinder reticle, verify marker size (cm), average 5 stable pose
 *      detections to lock exact 3D distance & orientation (or skip to IMU only).
 *   3. Live WebRTC streaming HUD with telemetry, Flip/Torch/Sync/Leave controls,
 *      and tap-to-recalibrate chip.
 */
import { createIcons, Camera, Compass, RefreshCw, LogOut, Crosshair, Zap, CheckCircle2 } from 'lucide';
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
  const CALIB_REQUIRED_SAMPLES = 5;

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
  let lockedCalibPose = null;
  let calibrating = false;
  let calibSamples = [];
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

      <!-- Step 1: Join Form -->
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
          After starting the camera, you'll be guided to <strong>calibrate distance</strong> using Origin Marker ID 0 (or skip to IMU-only).
        </div>

        <div id="join-error" style="color:var(--accent-rose);font-size:12px;display:none;"></div>

        <button class="btn btn-primary" id="btn-start-camera" style="height:40px;font-size:13px;">
          <i data-lucide="camera" style="width:16px;height:16px;"></i>
          Start Camera &amp; Calibrate
        </button>
        <button class="btn" id="btn-back-hub">Back to Hub Console</button>
      </div>

      <!-- Step 2: Guided Marker Distance Calibration Overlay -->
      <div class="cam-calib-overlay" id="cam-calib-overlay" style="display:none;">
        <div class="cam-calib-top">
          <span class="calib-step-badge">STEP 2 OF 2 · CALIBRATE DISTANCE</span>
        </div>

        <div class="cam-calib-center">
          <div class="calib-reticle" id="calib-reticle">
            <span class="ret-corner tl"></span>
            <span class="ret-corner tr"></span>
            <span class="ret-corner bl"></span>
            <span class="ret-corner br"></span>
            <span class="calib-ret-label" id="calib-ret-label">ALIGN MARKER ID 0</span>
          </div>
        </div>

        <div class="cam-calib-panel">
          <div class="calib-head-row">
            <div>
              <div class="calib-title" id="calib-title">Calibrate Camera Distance</div>
              <div class="calib-status" id="calib-status-text">Point rear camera at Origin Marker ID 0</div>
            </div>
            <div class="calib-dist-box">
              <span>DIST</span>
              <strong id="calib-live-dist">—</strong>
            </div>
          </div>

          <div class="calib-progress-track">
            <div class="calib-progress-fill" id="calib-progress-fill"></div>
          </div>

          <div class="control-row">
            <div class="control-head">
              <span>Marker Size (black border)</span>
              <span class="mono" id="calib-marker-val">${markerSizeCm} cm</span>
            </div>
            <input type="range" id="calib-marker-range" min="10" max="50" step="1" value="${markerSizeCm}" />
          </div>

          <div class="calib-actions">
            <button class="btn" id="btn-calib-skip">Skip (IMU Only)</button>
            <button class="btn btn-primary" id="btn-calib-lock" disabled>
              <i data-lucide="check-circle-2" style="width:14px;height:14px;"></i>
              Lock Distance
            </button>
          </div>
        </div>
      </div>

      <!-- Step 3: Live Streaming HUD -->
      <div class="cam-hud-top" id="cam-hud-top" style="display:none;">
        <div class="room-chip" style="background:rgba(11,14,17,0.78);">
          <span class="status-dot warn" id="cam-conn-dot"></span>
          <strong id="cam-label-badge">${assignedLabel}</strong>
          <span id="cam-room-badge">${roomId}</span>
        </div>
        <button class="room-chip" style="background:rgba(11,14,17,0.82);cursor:pointer;" id="cam-lock-chip" title="Tap to re-calibrate distance with marker">
          <i data-lucide="crosshair" style="width:13px;height:13px;"></i>
          <span id="cam-lock-text">Calibrate</span>
        </button>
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

  createIcons({
    icons: { Camera, Compass, RefreshCw, LogOut, Crosshair, Zap, CheckCircle2 },
    root: container,
  });

  const video = container.querySelector('#cam-video');
  const overlay = container.querySelector('#cam-overlay');
  const oCtx = overlay.getContext('2d');
  const joinScreen = container.querySelector('#cam-join-screen');
  const calibOverlay = container.querySelector('#cam-calib-overlay');
  const hudTop = container.querySelector('#cam-hud-top');
  const hudBottom = container.querySelector('#cam-hud-bottom');
  const joinError = container.querySelector('#join-error');

  function showError(msg) {
    joinError.textContent = msg;
    joinError.style.display = 'block';
  }

  function updateCalibUI(det) {
    const statusEl = container.querySelector('#calib-status-text');
    const distEl = container.querySelector('#calib-live-dist');
    const barEl = container.querySelector('#calib-progress-fill');
    const reticleEl = container.querySelector('#calib-reticle');
    const retLabel = container.querySelector('#calib-ret-label');
    const lockBtn = container.querySelector('#btn-calib-lock');

    const pct = Math.min(100, Math.round((calibSamples.length / CALIB_REQUIRED_SAMPLES) * 100));
    if (barEl) barEl.style.width = `${pct}%`;

    if (det && det.pose) {
      const avgDist =
        calibSamples.length > 0
          ? calibSamples.reduce((s, p) => s + p.distance, 0) / calibSamples.length
          : det.pose.distance;
      if (statusEl) {
        statusEl.textContent = `Marker #${det.id} detected — hold steady (${calibSamples.length}/${CALIB_REQUIRED_SAMPLES})`;
        statusEl.style.color = 'var(--accent-emerald)';
      }
      if (distEl) distEl.textContent = `${avgDist.toFixed(2)}m`;
      if (reticleEl) reticleEl.classList.add('locked');
      if (retLabel) retLabel.textContent = `ID ${det.id} · ${avgDist.toFixed(2)} m`;
      if (lockBtn) lockBtn.disabled = false;
    } else {
      if (statusEl) {
        statusEl.textContent =
          calibSamples.length > 0
            ? 'Hold Marker ID 0 steady inside frame…'
            : 'Point rear camera at Origin Marker ID 0';
        statusEl.style.color = 'var(--text-secondary)';
      }
      if (distEl) {
        if (calibSamples.length > 0) {
          const avgDist = calibSamples.reduce((s, p) => s + p.distance, 0) / calibSamples.length;
          distEl.textContent = `${avgDist.toFixed(2)}m`;
        } else {
          distEl.textContent = '—';
        }
      }
      if (reticleEl) reticleEl.classList.remove('locked');
      if (retLabel) retLabel.textContent = 'ALIGN MARKER ID 0';
      if (lockBtn) lockBtn.disabled = calibSamples.length === 0;
    }
  }

  function openCalibrationStep() {
    calibrating = true;
    calibSamples = [];
    calibOverlay.style.display = 'flex';
    hudTop.style.display = 'none';
    hudBottom.style.display = 'none';
    const range = container.querySelector('#calib-marker-range');
    const val = container.querySelector('#calib-marker-val');
    if (range) range.value = String(markerSizeCm);
    if (val) val.textContent = `${markerSizeCm} cm`;
    updateCalibUI(null);
  }

  function closeCalibrationStep() {
    calibrating = false;
    calibOverlay.style.display = 'none';
    hudTop.style.display = 'flex';
    hudBottom.style.display = 'flex';
  }

  function finalizeCalibration() {
    if (calibSamples.length === 0) {
      closeCalibrationStep();
      toast('Skipped marker calibration (using IMU)');
      return;
    }

    const n = calibSamples.length;
    const avgPos = {
      x: calibSamples.reduce((s, p) => s + p.position.x, 0) / n,
      y: calibSamples.reduce((s, p) => s + p.position.y, 0) / n,
      z: calibSamples.reduce((s, p) => s + p.position.z, 0) / n,
    };
    const avgRot = {
      yaw: calibSamples.reduce((s, p) => s + p.rotation.yaw, 0) / n,
      pitch: calibSamples.reduce((s, p) => s + p.rotation.pitch, 0) / n,
      roll: calibSamples.reduce((s, p) => s + p.rotation.roll, 0) / n,
    };
    const avgDist = Math.hypot(avgPos.x, avgPos.y, avgPos.z);

    lockedCalibPose = {
      markerId: calibSamples[n - 1].markerId ?? 0,
      position: avgPos,
      rotation: avgRot,
      R: calibSamples[n - 1].R,
      distance: avgDist,
      timestamp: Date.now(),
    };
    lastMarkerPose = lockedCalibPose;

    const telDist = container.querySelector('#tel-dist');
    const lockChip = container.querySelector('#cam-lock-text');
    if (telDist) telDist.textContent = `${avgDist.toFixed(2)}m`;
    if (lockChip) lockChip.textContent = `Locked · ${avgDist.toFixed(2)}m`;

    if (signaling) {
      signaling.sendCalibrationPulse({
        markerSizeCm,
        pose: {
          imu: imuActive ? imuEuler : null,
          marker: lockedCalibPose,
          fov: 58,
        },
      });
    }

    closeCalibrationStep();
    toast(`Camera distance calibrated: ${avgDist.toFixed(2)} m`);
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
        'Camera API unavailable. On phones, open the HTTPS Netlify URL (or accept the local HTTPS certificate prompt once).'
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

      const primaryDet = dets.find((d) => d.id === 0 && d.pose) || dets.find((d) => d.pose) || null;
      if (primaryDet) {
        lastMarkerPose = {
          markerId: primaryDet.id,
          ...primaryDet.pose,
          timestamp: Date.now(),
        };

        if (calibrating) {
          calibSamples.push(lastMarkerPose);
          if (calibSamples.length > CALIB_REQUIRED_SAMPLES) {
            calibSamples.shift();
          }
          updateCalibUI(primaryDet);
          if (calibSamples.length >= CALIB_REQUIRED_SAMPLES) {
            finalizeCalibration();
            return;
          }
        }
      } else if (calibrating) {
        updateCalibUI(null);
      }

      const lockChip = container.querySelector('#cam-lock-text');
      const telDist = container.querySelector('#tel-dist');
      if (primaryDet) {
        if (lockChip) lockChip.textContent = `ID ${primaryDet.id} · ${primaryDet.pose.distance.toFixed(2)}m`;
        if (telDist) telDist.textContent = `${primaryDet.pose.distance.toFixed(2)}m`;
      } else if (lockedCalibPose) {
        if (lockChip) lockChip.textContent = `Locked · ${lockedCalibPose.distance.toFixed(2)}m`;
        if (telDist) telDist.textContent = `${lockedCalibPose.distance.toFixed(2)}m*`;
      } else {
        if (lockChip) lockChip.textContent = imuActive ? 'Calibrate (IMU)' : 'Calibrate';
        if (telDist) telDist.textContent = '—';
      }
    }, 200);

    function drawHud() {
      animId = requestAnimationFrame(drawHud);
      if (overlay.width !== container.clientWidth || overlay.height !== container.clientHeight) {
        resizeOverlay();
      }
      oCtx.clearRect(0, 0, overlay.width, overlay.height);

      // Subtle center reticle when not in calibration mode
      if (!calibrating) {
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
      }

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
      const activeMarker = freshMarker ? lastMarkerPose : lockedCalibPose;
      const pose = {
        imu: imuActive ? imuEuler : null,
        marker: activeMarker || null,
        fov: 58,
      };
      signaling.sendPose(pose, {
        resolution,
        imuActive,
        markerLocked: Boolean(activeMarker),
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
    container.querySelector('#cam-room-badge').textContent = roomId;

    // Immediately show Step 2: Guided marker distance calibration overlay
    openCalibrationStep();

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
        if (msg.markerSizeCm) {
          markerSizeCm = Number(msg.markerSizeCm);
          const range = container.querySelector('#calib-marker-range');
          const val = container.querySelector('#calib-marker-val');
          if (range) range.value = String(markerSizeCm);
          if (val) val.textContent = `${markerSizeCm} cm`;
        }
        toast('Calibration marker size synced from Hub');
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

  container.querySelector('#calib-marker-range').addEventListener('input', (e) => {
    markerSizeCm = Number(e.target.value);
    container.querySelector('#calib-marker-val').textContent = `${markerSizeCm} cm`;
    calibSamples = [];
    updateCalibUI(null);
  });

  container.querySelector('#btn-calib-skip').addEventListener('click', () => {
    closeCalibrationStep();
    toast('Using IMU orientation (tap badge anytime to calibrate)');
  });

  container.querySelector('#btn-calib-lock').addEventListener('click', finalizeCalibration);

  container.querySelector('#cam-lock-chip').addEventListener('click', () => {
    openCalibrationStep();
  });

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
      markerSizeCm,
      pose: {
        imu: imuActive ? imuEuler : null,
        marker: lockedCalibPose || lastMarkerPose,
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
