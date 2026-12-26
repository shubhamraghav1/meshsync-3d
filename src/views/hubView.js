/**
 * MeshSync 3D — Server Hub Console (`/`).
 *
 * Acts as the central processing node ("Phone 3" or desktop):
 *   - Live Hub Mode: receives N concurrent WebRTC video streams + IMU/marker
 *     telemetry from mobile Camera Nodes via QR-code room joining.
 *   - Simulator Mode: renders 2..8 virtual cameras in real 3D scenes so users
 *     can immediately test multi-view calibration, triangulation, and scaling.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  createIcons,
  Plus,
  QrCode,
  Download,
  Play,
  Pause,
  RotateCcw,
  Trash2,
  Grid,
  Crosshair,
  Eye,
  Layers,
  PanelLeft,
  PanelRight,
  Copy,
  X,
  ScanLine,
  Radio,
  Cpu,
} from 'lucide';
import { SignalingClient, detectLocalBackend } from '../net/signaling.js';
import { MultiCameraSimulator, SIM_SCENES } from '../engine/simulator.js';
import { VoxelFusionGrid, reconstructMultiView, reconstructLiveReliefSplats } from '../engine/stereoMatcher.js';
import { drawMarkerToCanvas, detectMarkers } from '../engine/arucoDetector.js';
import { computeCameraNetworkStats, eulerYXZToMat3 } from '../engine/math3d.js';
import { exportToOBJ, exportToPLY } from '../engine/exporter.js';
import QRCode from 'qrcode';

function makeTextSprite(text, color = '#7dd3fc', bg = 'rgba(11,14,17,0.82)') {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.font = '600 28px "JetBrains Mono", monospace';
  const tw = ctx.measureText(text).width;
  const pw = Math.min(248, tw + 28);
  const ph = 44;
  const px = (256 - pw) / 2;
  const py = 10;

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(px, py, pw, ph, 10);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 128, 33);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.75, 0.19, 1);
  sprite.renderOrder = 20;
  return sprite;
}

export function mountHubView(container, navigate, toast) {
  let mode = 'simulator'; // 'simulator' | 'live'
  let renderMode = 'mesh'; // 'mesh' | 'wireframe' | 'points' | 'depth'
  let running = true;
  let accumulate = true;
  let autoMarkerCalib = true;
  let useHybridDepth = true; // In simulator mode: fast geometric depth assist vs pure pixel NCC
  let markerSizeCm = 22;
  let gridStride = 4;
  let maxEdgeLen = 0.42;
  let voxelSize = 0.06;
  let splatSize = 1.6;
  let selectedCamId = null;

  let overlays = {
    frustums: true,
    baselines: true,
    rays: true,
    grid: true,
  };

  const isMobileInit = window.innerWidth <= 960 || window.innerHeight <= 520;
  let railCollapsed = isMobileInit;
  let inspectorCollapsed = isMobileInit;

  let roomId = 'MS-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  let signaling = null;
  let liveCameras = new Map(); // id -> { id, label, videoEl, stream, canvasEl, position, rotation, fov, calibrationStatus, manualOverride, lastImu, lastMarker, meta }
  let lastMeshResult = null;
  let networkInfo = null;
  let frameTick = 0;

  const voxelGrid = new VoxelFusionGrid(voxelSize, 18000);
  const sim = new MultiCameraSimulator({ frameWidth: 160, frameHeight: 120, markerSizeMeters: 0.36 });

  const liveWorkCanvas = document.createElement('canvas');
  liveWorkCanvas.width = 160;
  liveWorkCanvas.height = 120;
  const liveWorkCtx = liveWorkCanvas.getContext('2d', { willReadFrequently: true });

  // ==================== Build Shell HTML ====================
  container.innerHTML = `
    <div class="hub-shell">
      <header class="topbar">
        <div class="topbar-group">
          <button class="btn btn-icon" id="btn-toggle-rail" title="Toggle camera rail">
            <i data-lucide="panel-left" style="width:15px;height:15px;"></i>
          </button>
          <div class="brand">
            <svg viewBox="0 0 128 128" fill="none">
              <rect width="128" height="128" rx="28" fill="#171d25"/>
              <polygon points="64,22 100,43 100,85 64,106 28,85 28,43" stroke="#f0a43b" stroke-width="4" stroke-linejoin="round"/>
              <polyline points="28,43 64,64 100,43" stroke="#f0a43b" stroke-width="3.5" stroke-linejoin="round"/>
              <line x1="64" y1="64" x2="64" y2="106" stroke="#f0a43b" stroke-width="3.5"/>
              <circle cx="24" cy="30" r="7" fill="#38bdf8"/>
              <circle cx="104" cy="30" r="7" fill="#38bdf8"/>
            </svg>
            <span class="brand-text">MeshSync 3D</span>
          </div>

          <div class="segmented" id="mode-switcher">
            <button data-mode="simulator" class="active"><span class="hide-mobile">Simulator</span><span class="show-mobile">Sim</span></button>
            <button data-mode="live"><span class="hide-mobile">Live Hub</span><span class="show-mobile">Live</span></button>
          </div>

          <div class="room-chip hide-mobile" id="room-chip" title="Share this room code with phones joining the Hub">
            <span class="status-dot ok" id="hub-status-dot"></span>
            <span id="hub-status-label">SIM</span>
            <strong id="hub-room-code">${roomId}</strong>
          </div>
        </div>

        <div class="topbar-group">
          <button class="btn hide-mobile" id="btn-open-marker" title="Printable ArUco calibration marker">
            <i data-lucide="scan-line" style="width:14px;height:14px;"></i>
            <span>Marker</span>
          </button>
          <button class="btn btn-cyan" id="btn-open-qr" title="Connect phone cameras via QR code">
            <i data-lucide="qr-code" style="width:14px;height:14px;"></i>
            <span class="hide-mobile">Join Phone</span>
            <span class="show-mobile">Join</span>
          </button>
          <button class="btn" id="btn-export-mesh" title="Export reconstructed 3D mesh (.OBJ / .PLY)">
            <i data-lucide="download" style="width:14px;height:14px;"></i>
            <span class="hide-mobile">Export</span>
          </button>
          <button class="btn btn-icon" id="btn-toggle-inspector" title="Toggle inspector panel">
            <i data-lucide="panel-right" style="width:15px;height:15px;"></i>
          </button>
        </div>
      </header>

      <div class="hub-body${railCollapsed ? ' rail-collapsed' : ''}${inspectorCollapsed ? ' inspector-collapsed' : ''}" id="hub-body">
        <!-- Left Camera Nodes Rail -->
        <aside class="side-panel${railCollapsed ? ' collapsed' : ''}" id="camera-rail">
          <div class="panel-header">
            <div class="panel-title">
              <i data-lucide="radio" style="width:13px;height:13px;"></i>
              Cameras <span class="mono" id="rail-cam-count">(2)</span>
            </div>
            <button class="btn btn-sm btn-primary" id="btn-add-cam-top">
              <i data-lucide="plus" style="width:12px;height:12px;"></i> Add
            </button>
          </div>
          <div class="panel-scroll" id="camera-list"></div>
          <div class="rail-footer" id="rail-footer"></div>
        </aside>

        <!-- Center 3D Viewport -->
        <main class="viewport-wrap" id="viewport-wrap">
          <canvas class="viewport-canvas" id="vp-canvas"></canvas>

          <div class="vp-hud-top">
            <div class="segmented" id="render-mode-tabs">
              <button data-render="splats">Splats</button>
              <button data-render="mesh" class="active">Mesh</button>
              <button data-render="wireframe">Wire</button>
              <button data-render="points">Points</button>
              <button data-render="depth">Depth</button>
            </div>

            <div class="hud-bar hide-mobile">
              <button class="hud-chip active-cyan" data-overlay="frustums" title="Show camera frustums">Frustums</button>
              <button class="hud-chip active-cyan" data-overlay="baselines" title="Show inter-camera baselines">Baselines</button>
              <button class="hud-chip active-cyan" data-overlay="rays" title="Show triangulation rays">Rays</button>
              <button class="hud-chip active-cyan" data-overlay="grid" title="Show calibration floor grid">Grid</button>
            </div>
          </div>

          <div class="vp-empty-state" id="live-empty-state" style="display:none;">
            <div class="vp-empty-card">
              <h3>Waiting for Camera Streams</h3>
              <p>
                Open <strong>Join Phone</strong> to scan the QR code from 2 or more phones.
                This device acts as the central server and fuses all incoming streams into a live 3D mesh.
              </p>
              <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
                <button class="btn btn-primary" id="btn-empty-qr">Show QR Code</button>
                <button class="btn" id="btn-empty-sim">Try Simulator</button>
              </div>
            </div>
          </div>

          <div class="vp-hud-bottom">
            <div class="hud-bar">
              <button class="hud-chip active" id="btn-play-pause">
                <i data-lucide="pause" style="width:13px;height:13px;"></i>
                <span id="play-pause-label">Live</span>
              </button>
              <button class="hud-chip" id="btn-clear-mesh" title="Clear accumulated voxels">
                <i data-lucide="trash-2" style="width:13px;height:13px;"></i> Clear
              </button>
              <button class="hud-chip" id="btn-reset-view" title="Reset 3D camera orbit">
                <i data-lucide="rotate-ccw" style="width:13px;height:13px;"></i> Reset
              </button>
            </div>

            <div class="vp-stats-pill" id="vp-stats-pill">
              <span>VTX <b id="vp-vtx">0</b></span>
              <span>TRI <b id="vp-tri">0</b></span>
              <span>COV <b id="vp-cov">0%</b></span>
              <span class="hide-mobile"><b id="vp-ms">0</b>ms</span>
            </div>
          </div>
        </main>

        <!-- Right Inspector Panel -->
        <aside class="side-panel right${inspectorCollapsed ? ' collapsed' : ''}" id="inspector-panel">
          <div class="panel-header">
            <div class="panel-title">
              <i data-lucide="cpu" style="width:13px;height:13px;"></i>
              Reconstruction
            </div>
          </div>
          <div class="panel-scroll" id="inspector-scroll">
            <!-- Telemetry Metrics -->
            <div class="inspector-section">
              <div class="section-label">
                <span>Live Telemetry</span>
                <span class="mono" id="stat-cam-badge">2 Cams</span>
              </div>
              <div class="metric-grid">
                <div class="metric-cell">
                  <div class="m-label">Coverage (360°)</div>
                  <div class="m-val emerald" id="stat-coverage">0%</div>
                </div>
                <div class="metric-cell">
                  <div class="m-label">Reproj. Error</div>
                  <div class="m-val amber" id="stat-reproj">0.00 px</div>
                </div>
                <div class="metric-cell">
                  <div class="m-label">Avg Parallax</div>
                  <div class="m-val cyan" id="stat-parallax">0.0°</div>
                </div>
                <div class="metric-cell">
                  <div class="m-label">Fused Voxels</div>
                  <div class="m-val" id="stat-voxels">0</div>
                </div>
              </div>
              <div class="baseline-list" id="baseline-list"></div>
            </div>

            <!-- Selected Camera Pose Override -->
            <div class="inspector-section" id="pose-inspector">
              <div class="section-label">
                <span>Camera Pose</span>
                <span class="mono" id="pose-cam-name">None</span>
              </div>
              <div id="pose-controls-body" style="color:var(--text-muted);font-size:11.5px;">
                Select any camera on the left to adjust its 3D position, orientation, or FOV.
              </div>
            </div>

            <!-- Calibration & Scene Controls -->
            <div class="inspector-section">
              <div class="section-label"><span>Calibration &amp; Source</span></div>

              <div class="control-row" id="sim-scene-row">
                <label class="control-head" for="sim-scene-select">Simulator Scene</label>
                <select id="sim-scene-select" class="select-input">
                  ${SIM_SCENES.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}
                </select>
              </div>

              <div class="toggle-line" id="hybrid-depth-row">
                <span>Fast Depth Assist (Sim)</span>
                <div class="toggle-switch on" id="toggle-hybrid-depth"></div>
              </div>

              <div class="toggle-line">
                <span>Auto ArUco Marker Lock</span>
                <div class="toggle-switch on" id="toggle-marker-lock"></div>
              </div>

              <div class="control-row">
                <div class="control-head">
                  <span>Marker Size (cm)</span>
                  <span class="mono" id="val-marker-cm">${markerSizeCm} cm</span>
                </div>
                <input type="range" id="range-marker-cm" min="10" max="50" step="1" value="${markerSizeCm}" />
              </div>

              <button class="btn btn-sm" id="btn-recalibrate" style="width:100%;">
                <i data-lucide="crosshair" style="width:12px;height:12px;"></i> Re-calibrate All Cameras
              </button>
            </div>

            <!-- Mesh Pipeline Settings -->
            <div class="inspector-section">
              <div class="section-label"><span>Mesh Pipeline</span></div>

              <div class="toggle-line">
                <span>Accumulate Voxels</span>
                <div class="toggle-switch on" id="toggle-accumulate"></div>
              </div>

              <div class="control-row">
                <div class="control-head">
                  <span>Sampling Stride</span>
                  <span class="mono" id="val-stride">${gridStride}px</span>
                </div>
                <input type="range" id="range-stride" min="3" max="9" step="1" value="${gridStride}" />
              </div>

              <div class="control-row">
                <div class="control-head">
                  <span>Max Mesh Edge</span>
                  <span class="mono" id="val-edge">${maxEdgeLen.toFixed(2)}m</span>
                </div>
                <input type="range" id="range-edge" min="0.18" max="0.85" step="0.02" value="${maxEdgeLen}" />
              </div>

              <div class="control-row">
                <div class="control-head">
                  <span>Voxel Size</span>
                  <span class="mono" id="val-voxel">${voxelSize.toFixed(2)}m</span>
                </div>
                <input type="range" id="range-voxel" min="0.03" max="0.14" step="0.01" value="${voxelSize}" />
              </div>

              <div class="control-row">
                <div class="control-head">
                  <span>Splat Size</span>
                  <span class="mono" id="val-splat">${splatSize.toFixed(1)}×</span>
                </div>
                <input type="range" id="range-splat-size" min="0.6" max="3.5" step="0.1" value="${splatSize}" />
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  `;

  createIcons({
    icons: {
      Plus,
      QrCode,
      Download,
      Play,
      Pause,
      RotateCcw,
      Trash2,
      Grid,
      Crosshair,
      Eye,
      Layers,
      PanelLeft,
      PanelRight,
      Copy,
      X,
      ScanLine,
      Radio,
      Cpu,
    },
    root: container,
  });

  // ==================== Three.js 3D Scene Setup ====================
  const vpWrap = container.querySelector('#viewport-wrap');
  const vpCanvas = container.querySelector('#vp-canvas');

  const renderer = new THREE.WebGLRenderer({ canvas: vpCanvas, antialias: true, alpha: false });
  renderer.setClearColor(0x0b0e11, 1);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(48, 16 / 9, 0.05, 80);
  camera.position.set(4.6, 3.6, 5.4);

  const controls = new OrbitControls(camera, vpCanvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.target.set(0, 0.45, -0.35);
  controls.minDistance = 0.9;
  controls.maxDistance = 18;
  controls.update();

  // Lighting
  scene.add(new THREE.HemisphereLight('#e6f0fa', '#28313c', 1.4));
  const dirLight = new THREE.DirectionalLight('#fff3e0', 1.5);
  dirLight.position.set(4, 7, 5);
  scene.add(dirLight);
  const backLight = new THREE.DirectionalLight('#7dd3fc', 0.8);
  backLight.position.set(-5, 3, -5);
  scene.add(backLight);

  // Floor Grid & Origin Marker
  const gridGroup = new THREE.Group();
  const gridHelper = new THREE.GridHelper(10, 20, '#334155', '#1d252f');
  gridGroup.add(gridHelper);
  const axesHelper = new THREE.AxesHelper(0.65);
  axesHelper.position.y = 0.008;
  gridGroup.add(axesHelper);

  const markerTexCanvas = document.createElement('canvas');
  drawMarkerToCanvas(markerTexCanvas, 0, 256, 1);
  const markerTex = new THREE.CanvasTexture(markerTexCanvas);
  markerTex.magFilter = THREE.NearestFilter;
  markerTex.colorSpace = THREE.SRGBColorSpace;
  const originMarker = new THREE.Mesh(
    new THREE.PlaneGeometry(0.48, 0.48),
    new THREE.MeshBasicMaterial({ map: markerTex, transparent: true, opacity: 0.9 })
  );
  originMarker.rotation.x = -Math.PI / 2;
  originMarker.position.set(0, 0.005, 0.28);
  gridGroup.add(originMarker);
  scene.add(gridGroup);

  // Reconstructed Mesh / Wireframe / Points objects
  const meshGeo = new THREE.BufferGeometry();
  const meshMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.72,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });
  const meshObj = new THREE.Mesh(meshGeo, meshMat);
  scene.add(meshObj);

  const wireMat = new THREE.MeshBasicMaterial({
    color: '#f0a43b',
    wireframe: true,
    transparent: true,
    opacity: 0.65,
  });
  const wireObj = new THREE.Mesh(meshGeo, wireMat);
  wireObj.visible = false;
  scene.add(wireObj);

  const depthMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  const depthObj = new THREE.Mesh(meshGeo, depthMat);
  depthObj.visible = false;
  scene.add(depthObj);

  const cloudGeo = new THREE.BufferGeometry();
  cloudGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  cloudGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(0), 3));
  cloudGeo.setAttribute('aScale', new THREE.BufferAttribute(new Float32Array(0), 1));
  cloudGeo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(0), 1));
  const cloudMat = new THREE.PointsMaterial({
    size: 0.055,
    vertexColors: true,
    sizeAttenuation: true,
  });
  const cloudObj = new THREE.Points(cloudGeo, cloudMat);
  cloudObj.visible = false;
  scene.add(cloudObj);

  // Real-time GLSL Gaussian Splatting renderer (soft radial Gaussian kernels with perspective scaling)
  const splatMat = new THREE.ShaderMaterial({
    uniforms: {
      uScale: { value: splatSize },
      uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
      uViewportHeight: { value: vpWrap.clientHeight || 480 },
    },
    vertexShader: `
      attribute float aScale;
      attribute float aAlpha;
      varying vec3 vColor;
      varying float vAlpha;
      uniform float uScale;
      uniform float uPixelRatio;
      uniform float uViewportHeight;
      void main() {
        vColor = color;
        vAlpha = aAlpha;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        float dist = max(0.35, -mvPosition.z);
        float pointSize = (aScale * uScale * uViewportHeight * 0.62 * uPixelRatio) / dist;
        gl_PointSize = clamp(pointSize, 3.0, 96.0);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 cxy = 2.0 * gl_PointCoord - 1.0;
        float r2 = dot(cxy, cxy);
        if (r2 > 1.0) discard;
        // True Gaussian radial falloff with subtle crisp core
        float gauss = exp(-r2 * 3.6);
        float alpha = gauss * vAlpha;
        if (alpha < 0.03) discard;
        // Subtle core brightness boost so overlapping splats feel solid and luminous
        vec3 col = vColor * (0.94 + 0.14 * (1.0 - r2));
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: true,
    depthTest: true,
    vertexColors: true,
  });
  const splatObj = new THREE.Points(cloudGeo, splatMat);
  splatObj.visible = false;
  scene.add(splatObj);

  // Dynamic overlay groups
  const frustumGroup = new THREE.Group();
  const baselineGroup = new THREE.Group();
  const rayGroup = new THREE.Group();
  scene.add(frustumGroup, baselineGroup, rayGroup);

  function resizeViewport() {
    const w = vpWrap.clientWidth || 640;
    const h = vpWrap.clientHeight || 480;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    splatMat.uniforms.uViewportHeight.value = h;
  }
  const ro = new ResizeObserver(resizeViewport);
  ro.observe(vpWrap);
  resizeViewport();

  function clearGroup(group) {
    while (group.children.length > 0) {
      const ch = group.children[0];
      group.remove(ch);
      if (ch.geometry) ch.geometry.dispose();
      if (ch.material) {
        if (ch.material.map) ch.material.map.dispose();
        ch.material.dispose();
      }
    }
  }

  function updateCameraGizmos(cams, rays) {
    clearGroup(frustumGroup);
    clearGroup(baselineGroup);
    clearGroup(rayGroup);

    frustumGroup.visible = overlays.frustums;
    baselineGroup.visible = overlays.baselines;
    rayGroup.visible = overlays.rays;
    gridGroup.visible = overlays.grid;

    // Camera frustums
    if (overlays.frustums) {
      for (const cam of cams) {
        const isSel = cam.id === selectedCamId;
        const color = isSel ? 0xf0a43b : 0x38bdf8;
        const group = new THREE.Group();
        group.position.set(cam.position.x, cam.position.y, cam.position.z);

        const R = eulerYXZToMat3(cam.rotation.yaw, cam.rotation.pitch, cam.rotation.roll);
        const m4 = new THREE.Matrix4().set(
          R[0], R[1], R[2], 0,
          R[3], R[4], R[5], 0,
          R[6], R[7], R[8], 0,
          0, 0, 0, 1
        );
        group.quaternion.setFromRotationMatrix(m4);

        // Camera body box
        const body = new THREE.Mesh(
          new THREE.BoxGeometry(0.14, 0.09, 0.08),
          new THREE.MeshStandardMaterial({ color: isSel ? 0xf0a43b : 0x26323f, roughness: 0.4, metalness: 0.5 })
        );
        group.add(body);

        // Frustum wireframe pyramid along -Z
        const d = 0.45;
        const hh = d * Math.tan(((cam.fov || 56) * Math.PI) / 360);
        const hw = hh * (4 / 3);
        const pts = [
          new THREE.Vector3(0, 0, 0), new THREE.Vector3(-hw, hh, -d),
          new THREE.Vector3(0, 0, 0), new THREE.Vector3(hw, hh, -d),
          new THREE.Vector3(0, 0, 0), new THREE.Vector3(hw, -hh, -d),
          new THREE.Vector3(0, 0, 0), new THREE.Vector3(-hw, -hh, -d),
          new THREE.Vector3(-hw, hh, -d), new THREE.Vector3(hw, hh, -d),
          new THREE.Vector3(hw, hh, -d), new THREE.Vector3(hw, -hh, -d),
          new THREE.Vector3(hw, -hh, -d), new THREE.Vector3(-hw, -hh, -d),
          new THREE.Vector3(-hw, -hh, -d), new THREE.Vector3(-hw, hh, -d),
        ];
        const fGeo = new THREE.BufferGeometry().setFromPoints(pts);
        const fLine = new THREE.LineSegments(fGeo, new THREE.LineBasicMaterial({ color }));
        group.add(fLine);

        const label = makeTextSprite(cam.label, isSel ? '#f0a43b' : '#7dd3fc');
        label.position.set(0, 0.24, 0);
        group.add(label);

        frustumGroup.add(group);
      }
    }

    // Inter-camera baseline segments + distance tags
    if (overlays.baselines && cams.length >= 2) {
      const stats = computeCameraNetworkStats(cams);
      const linePts = [];
      let pairIdx = 0;
      for (const pair of stats.pairs.slice(0, 12)) {
        const a = pair.a.position;
        const b = pair.b.position;
        linePts.push(new THREE.Vector3(a.x, a.y, a.z), new THREE.Vector3(b.x, b.y, b.z));
        if (cams.length <= 5) {
          const mid = makeTextSprite(`${pair.distance.toFixed(2)}m`, '#98a5b3', 'rgba(11,14,17,0.78)');
          mid.scale.set(0.56, 0.14, 1);
          const frac = 0.44 + (pairIdx % 3) * 0.06;
          mid.position.set(
            a.x + (b.x - a.x) * frac,
            a.y + (b.y - a.y) * frac + 0.1 + (pairIdx % 3) * 0.16,
            a.z + (b.z - a.z) * frac
          );
          baselineGroup.add(mid);
        }
        pairIdx++;
      }
      const bGeo = new THREE.BufferGeometry().setFromPoints(linePts);
      const bMat = new THREE.LineDashedMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.45,
        dashSize: 0.1,
        gapSize: 0.08,
      });
      const bLines = new THREE.LineSegments(bGeo, bMat);
      bLines.computeLineDistances();
      baselineGroup.add(bLines);
    }

    // Sample triangulation rays
    if (overlays.rays && rays && rays.length > 0) {
      const rPts = [];
      for (const ray of rays.slice(0, 24)) {
        const t = ray.target;
        for (const o of ray.origins) {
          rPts.push(new THREE.Vector3(o.x, o.y, o.z), new THREE.Vector3(t.x, t.y, t.z));
        }
      }
      if (rPts.length > 0) {
        const rGeo = new THREE.BufferGeometry().setFromPoints(rPts);
        const rMat = new THREE.LineBasicMaterial({ color: 0xf0a43b, transparent: true, opacity: 0.22 });
        rayGroup.add(new THREE.LineSegments(rGeo, rMat));
      }
    }
  }

  function applyRenderModeVisibility() {
    meshObj.visible = renderMode === 'mesh';
    wireObj.visible = renderMode === 'wireframe';
    depthObj.visible = renderMode === 'depth';
    cloudObj.visible = renderMode === 'points';
    splatObj.visible = renderMode === 'splats';

    if (lastMeshResult) {
      if (renderMode === 'depth') {
        meshGeo.setAttribute('color', new THREE.BufferAttribute(lastMeshResult.depthColors, 3));
      } else {
        meshGeo.setAttribute('color', new THREE.BufferAttribute(lastMeshResult.colors, 3));
      }
    }
  }

  function updateMeshGeometry(result) {
    lastMeshResult = result;
    meshGeo.setAttribute('position', new THREE.BufferAttribute(result.positions, 3));
    meshGeo.setAttribute('normal', new THREE.BufferAttribute(result.normals, 3));
    meshGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(renderMode === 'depth' ? result.depthColors : result.colors, 3)
    );
    meshGeo.setIndex(new THREE.BufferAttribute(result.indices, 1));
    meshGeo.computeBoundingSphere();

    cloudGeo.setAttribute('position', new THREE.BufferAttribute(result.cloudPositions, 3));
    cloudGeo.setAttribute('color', new THREE.BufferAttribute(result.cloudColors, 3));
    if (result.cloudScales && result.cloudAlphas) {
      cloudGeo.setAttribute('aScale', new THREE.BufferAttribute(result.cloudScales, 1));
      cloudGeo.setAttribute('aAlpha', new THREE.BufferAttribute(result.cloudAlphas, 1));
    }
    cloudGeo.computeBoundingSphere();

    applyRenderModeVisibility();

    // Update stats UI
    const s = result.stats;
    container.querySelector('#vp-vtx').textContent = s.vertexCount.toLocaleString();
    container.querySelector('#vp-tri').textContent = s.triangleCount.toLocaleString();
    container.querySelector('#vp-cov').textContent = `${s.coveragePct}%`;
    container.querySelector('#vp-ms').textContent = Math.round(s.computeMs);

    container.querySelector('#stat-cam-badge').textContent = `${s.cameraCount} Cams`;
    container.querySelector('#stat-coverage').textContent = `${s.coveragePct}%`;
    container.querySelector('#stat-reproj').textContent = `${s.reprojErrorPx.toFixed(2)} px`;
    container.querySelector('#stat-parallax').textContent = `${s.avgParallaxDeg.toFixed(1)}°`;
    container.querySelector('#stat-voxels').textContent = s.cloudCount.toLocaleString();
  }

  // ==================== Camera List & Pose Inspector ====================
  function getActiveCameraList() {
    return mode === 'simulator' ? sim.cameras : Array.from(liveCameras.values());
  }

  function renderCameraRail() {
    const cams = getActiveCameraList();
    container.querySelector('#rail-cam-count').textContent = `(${cams.length})`;

    const listEl = container.querySelector('#camera-list');
    listEl.innerHTML = '';

    if (cams.length === 0) {
      listEl.innerHTML = `
        <div class="info-note" style="text-align:center;">
          No phone cameras joined yet.<br/>Click <strong>Join Phone</strong> above to display the QR code.
        </div>
      `;
    } else {
      for (const cam of cams) {
        const card = document.createElement('div');
        card.className = `cam-card ${cam.id === selectedCamId ? 'selected' : ''}`;
        const lockClass =
          cam.calibrationStatus === 'marker-locked'
            ? 'locked'
            : cam.calibrationStatus === 'manual'
            ? 'manual'
            : 'imu';
        const lockText =
          cam.calibrationStatus === 'marker-locked'
            ? 'Marker Lock'
            : cam.calibrationStatus === 'manual'
            ? 'Manual Pose'
            : 'IMU Active';

        card.innerHTML = `
          <div class="cam-thumb-wrap" data-thumb-slot="${cam.id}">
            <div class="cam-thumb-overlay">
              <div class="cam-thumb-top">
                <span class="cam-badge">
                  <span class="status-dot ${lockClass === 'locked' ? 'ok' : lockClass === 'manual' ? 'warn' : 'info'}"></span>
                  ${cam.label}
                </span>
                ${
                  mode === 'simulator' && cams.length > 2
                    ? `<button class="btn btn-sm btn-icon" data-remove-cam="${cam.id}" title="Remove camera" style="width:22px;height:22px;background:rgba(11,14,17,0.75);pointer-events:auto;">×</button>`
                    : ''
                }
              </div>
              <div style="display:flex;justify-content:space-between;font-family:var(--font-mono);font-size:9.5px;color:#dbe4ee;">
                <span>${cam.resolution || '160×120'}</span>
                <span>FOV ${Math.round(cam.fov || 56)}°</span>
              </div>
            </div>
          </div>
          <div class="cam-meta">
            <span class="lock-label ${lockClass}">${lockText}</span>
            <span class="mono">${Math.hypot(cam.position.x, cam.position.y, cam.position.z).toFixed(2)}m</span>
          </div>
          <div class="cam-pose-strip">
            <span>X:${cam.position.x.toFixed(1)} Y:${cam.position.y.toFixed(1)} Z:${cam.position.z.toFixed(1)}</span>
            <span>Y:${Math.round(cam.rotation.yaw)}°</span>
          </div>
        `;

        const slot = card.querySelector(`[data-thumb-slot="${cam.id}"]`);
        const overlayEl = slot.querySelector('.cam-thumb-overlay');
        if (cam.thumbCanvas) {
          slot.insertBefore(cam.thumbCanvas, overlayEl);
        } else if (cam.videoEl) {
          slot.insertBefore(cam.videoEl, overlayEl);
        }

        card.addEventListener('click', (e) => {
          const rmBtn = e.target.closest('[data-remove-cam]');
          if (rmBtn) {
            e.stopPropagation();
            const rmId = rmBtn.dataset.removeCam;
            if (sim.removeVirtualCamera(rmId)) {
              if (selectedCamId === rmId) selectedCamId = null;
              voxelGrid.clear();
              renderCameraRail();
              renderPoseInspector();
              runReconstructionStep(true);
              toast('Removed virtual camera');
            }
            return;
          }
          selectedCamId = cam.id;
          renderCameraRail();
          renderPoseInspector();
          updateCameraGizmos(getActiveCameraList(), lastMeshResult?.rays);
        });

        listEl.appendChild(card);
      }
    }

    // Baseline pair summary in inspector
    const baselineList = container.querySelector('#baseline-list');
    const netStats = computeCameraNetworkStats(cams);
    if (netStats.pairCount === 0) {
      baselineList.innerHTML = '';
    } else {
      baselineList.innerHTML = netStats.pairs
        .slice(0, 4)
        .map(
          (p) =>
            `<div class="baseline-item"><span>${p.a.label} ↔ ${p.b.label}</span><strong>${p.distance.toFixed(2)} m</strong></div>`
        )
        .join('');
    }

    // Rail footer action
    const footer = container.querySelector('#rail-footer');
    if (mode === 'simulator') {
      footer.innerHTML = `
        <button class="btn btn-primary" id="btn-sim-add-cam" style="width:100%;">+ Add Virtual Camera (${cams.length}/8)</button>
        <button class="btn btn-sm" id="btn-sim-relayout" style="width:100%;">Auto-Space Ring Layout</button>
      `;
      footer.querySelector('#btn-sim-add-cam').addEventListener('click', () => {
        if (sim.cameras.length >= 8) {
          toast('Simulator cap: 8 virtual cameras');
          return;
        }
        const added = sim.addVirtualCamera();
        selectedCamId = added.id;
        renderCameraRail();
        renderPoseInspector();
        runReconstructionStep(true);
        toast(`Added ${added.label} — coverage expanded!`);
      });
      footer.querySelector('#btn-sim-relayout').addEventListener('click', () => {
        sim.relayoutCamerasOnArc();
        voxelGrid.clear();
        renderCameraRail();
        renderPoseInspector();
        runReconstructionStep(true);
      });
    } else {
      footer.innerHTML = `
        <button class="btn btn-cyan" id="btn-live-qr-footer" style="width:100%;">Show QR Code to Add Phone</button>
      `;
      footer.querySelector('#btn-live-qr-footer').addEventListener('click', openQrModal);
    }

    // Live mode empty state overlay
    container.querySelector('#live-empty-state').style.display =
      mode === 'live' && cams.length === 0 ? 'flex' : 'none';
  }

  function renderPoseInspector() {
    const cams = getActiveCameraList();
    const cam = cams.find((c) => c.id === selectedCamId);
    const nameEl = container.querySelector('#pose-cam-name');
    const bodyEl = container.querySelector('#pose-controls-body');

    if (!cam) {
      nameEl.textContent = 'None';
      bodyEl.innerHTML = 'Select a camera on the left to adjust its 3D position, orientation, or FOV.';
      return;
    }

    nameEl.textContent = cam.label;
    bodyEl.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:7px;">
        ${['x', 'y', 'z']
          .map(
            (axis) => `
          <div class="control-row">
            <div class="control-head">
              <span>Pos ${axis.toUpperCase()} (m)</span>
              <span class="mono" id="pv-${axis}">${cam.position[axis].toFixed(2)}m</span>
            </div>
            <input type="range" data-pose-pos="${axis}" min="${axis === 'y' ? 0.2 : -5}" max="${axis === 'y' ? 4 : 5}" step="0.05" value="${cam.position[axis]}" />
          </div>`
          )
          .join('')}
        ${['yaw', 'pitch', 'roll']
          .map(
            (ang) => `
          <div class="control-row">
            <div class="control-head">
              <span>${ang[0].toUpperCase() + ang.slice(1)} (°)</span>
              <span class="mono" id="pv-${ang}">${Math.round(cam.rotation[ang])}°</span>
            </div>
            <input type="range" data-pose-rot="${ang}" min="${ang === 'yaw' ? -180 : -85}" max="${ang === 'yaw' ? 180 : 85}" step="1" value="${cam.rotation[ang]}" />
          </div>`
          )
          .join('')}
        <div class="control-row">
          <div class="control-head">
            <span>Vertical FOV</span>
            <span class="mono" id="pv-fov">${Math.round(cam.fov || 56)}°</span>
          </div>
          <input type="range" data-pose-fov min="35" max="85" step="1" value="${cam.fov || 56}" />
        </div>
        ${
          mode === 'live'
            ? `<button class="btn btn-sm" id="btn-release-override">Release Manual Override</button>`
            : ''
        }
      </div>
    `;

    bodyEl.querySelectorAll('[data-pose-pos]').forEach((input) => {
      input.addEventListener('input', () => {
        const axis = input.dataset.posePos;
        cam.position[axis] = Number(input.value);
        cam.manualOverride = true;
        cam.calibrationStatus = 'manual';
        bodyEl.querySelector(`#pv-${axis}`).textContent = `${cam.position[axis].toFixed(2)}m`;
        updateCameraGizmos(getActiveCameraList(), lastMeshResult?.rays);
        if (!running) runReconstructionStep(false);
      });
    });

    bodyEl.querySelectorAll('[data-pose-rot]').forEach((input) => {
      input.addEventListener('input', () => {
        const ang = input.dataset.poseRot;
        cam.rotation[ang] = Number(input.value);
        cam.manualOverride = true;
        cam.calibrationStatus = 'manual';
        bodyEl.querySelector(`#pv-${ang}`).textContent = `${Math.round(cam.rotation[ang])}°`;
        updateCameraGizmos(getActiveCameraList(), lastMeshResult?.rays);
        if (!running) runReconstructionStep(false);
      });
    });

    const fovInput = bodyEl.querySelector('[data-pose-fov]');
    if (fovInput) {
      fovInput.addEventListener('input', () => {
        cam.fov = Number(fovInput.value);
        bodyEl.querySelector('#pv-fov').textContent = `${Math.round(cam.fov)}°`;
        updateCameraGizmos(getActiveCameraList(), lastMeshResult?.rays);
      });
    }

    const releaseBtn = bodyEl.querySelector('#btn-release-override');
    if (releaseBtn) {
      releaseBtn.addEventListener('click', () => {
        cam.manualOverride = false;
        cam.calibrationStatus = cam.lastMarker ? 'marker-locked' : 'imu-active';
        renderCameraRail();
        toast(`${cam.label} returned to auto-calibration`);
      });
    }
  }

  // ==================== Reconstruction Loop ====================
  function captureLiveFrames() {
    const out = [];
    const w = liveWorkCanvas.width;
    const h = liveWorkCanvas.height;
    for (const cam of liveCameras.values()) {
      if (!cam.videoEl || cam.videoEl.readyState < 2) continue;
      liveWorkCtx.drawImage(cam.videoEl, 0, 0, w, h);
      const imageData = liveWorkCtx.getImageData(0, 0, w, h);

      // Run Hub-side ArUco marker detection if enabled and not manually overridden
      if (autoMarkerCalib && !cam.manualOverride && frameTick % 3 === 0) {
        const dets = detectMarkers(imageData, {
          fovDeg: cam.fov || 58,
          markerSizeMeters: markerSizeCm / 100,
        });
        if (dets.length > 0 && dets[0].pose) {
          cam.position = dets[0].pose.position;
          cam.rotation = dets[0].pose.rotation;
          cam.calibrationStatus = 'marker-locked';
          cam.lastMarker = dets[0].pose;
        }
      }

      out.push({
        id: cam.id,
        label: cam.label,
        position: cam.position,
        rotation: cam.rotation,
        fov: cam.fov || 58,
        imageData,
      });
    }
    return out;
  }

  function runReconstructionStep(runMarkerCheck = false) {
    frameTick++;
    let frames = [];

    if (mode === 'simulator') {
      frames = sim.captureAll({
        runMarkerCheck: autoMarkerCalib && (runMarkerCheck || frameTick % 5 === 1),
        useHybridDepth,
      });
    } else {
      frames = captureLiveFrames();
    }

    const activeCams = getActiveCameraList();
    if (frames.length >= 2) {
      const isLive = mode === 'live';
      let result = reconstructMultiView(frames, voxelGrid, {
        gridStride,
        minDepth: isLive ? 0.25 : 0.45,
        maxDepth: 7.5,
        depthSteps: isLive ? 42 : 38,
        minMatchScore: isLive ? 0.34 : 0.52,
        maxEdgeLen,
        accumulate,
        gradThreshold: 3,
        maxReprojError: isLive ? 4.8 : 2.6,
        minParallaxDeg: isLive ? 2.0 : 6.0,
        minPeakGap: isLive ? 0.008 : 0.02,
      });

      // If handheld live phones lack marker lock / parallax, fall back seamlessly to
      // live multi-camera relief splats so the 3D scene immediately shows the real world
      if (isLive && result.stats.vertexCount < 50 && result.stats.cloudCount < 80) {
        result = reconstructLiveReliefSplats(frames, {
          gridStride: Math.max(4, gridStride),
          baseDepth: 1.55,
          reliefAmp: 0.42,
          maxEdgeLen: Math.max(0.28, maxEdgeLen),
          voxelSize,
        });
      }

      updateMeshGeometry(result);
      updateCameraGizmos(activeCams, result.rays);
    } else if (mode === 'live' && frames.length === 1) {
      const result = reconstructLiveReliefSplats(frames, {
        gridStride: Math.max(4, gridStride),
        baseDepth: 1.55,
        reliefAmp: 0.42,
        maxEdgeLen: Math.max(0.28, maxEdgeLen),
        voxelSize,
      });
      updateMeshGeometry(result);
      updateCameraGizmos(activeCams, result.rays);
    } else {
      updateCameraGizmos(activeCams, []);
    }
  }

  // ==================== Live WebRTC Signaling Setup ====================
  function ensureLiveSignaling() {
    if (signaling) return;
    signaling = new SignalingClient({
      onTransport: (t) => {
        const label = container.querySelector('#hub-status-label');
        if (label && mode === 'live') label.textContent = t === 'peerjs' ? 'P2P' : 'HUB';
      },
      onConnectionChange: (state) => {
        if (mode !== 'live') return;
        const dot = container.querySelector('#hub-status-dot');
        const label = container.querySelector('#hub-status-label');
        const activeTag = signaling?.transport === 'peerjs' ? 'P2P' : 'HUB';
        if (dot) dot.className = `status-dot ${state === 'connected' ? 'ok' : state === 'error' ? 'err' : 'warn'}`;
        if (label) label.textContent = state === 'connected' ? activeTag : 'WAIT';
      },
      onJoined: (msg) => {
        roomId = msg.roomId;
        const codeEl = container.querySelector('#hub-room-code');
        if (codeEl) codeEl.textContent = roomId;
        const modeNote = msg.transport === 'peerjs' ? 'P2P (Netlify)' : 'Local Server';
        toast(`Live Hub ready (${modeNote}) · Room ${roomId}`);
      },
      onCameraJoined: (msg) => {
        const idx = liveCameras.size;
        const defaultAngle = (idx * 38 - 19) * (Math.PI / 180);
        const videoEl = document.createElement('video');
        videoEl.autoplay = true;
        videoEl.playsInline = true;
        videoEl.muted = true;

        liveCameras.set(msg.cameraId, {
          id: msg.cameraId,
          label: msg.label || `CAM-${String(idx + 1).padStart(2, '0')}`,
          source: 'webrtc',
          videoEl,
          stream: null,
          position: {
            x: Math.sin(defaultAngle) * 0.9,
            y: 1.05,
            z: Math.cos(defaultAngle) * 0.9,
          },
          rotation: { yaw: idx * 38 - 19, pitch: -22, roll: 0 },
          fov: 58,
          calibrationStatus: 'imu-active',
          manualOverride: false,
          resolution: msg.meta?.resolution || '640×480',
        });
        renderCameraRail();
        toast(`${msg.label || 'Camera'} joined room ${roomId}`);
      },
      onRemoteStream: (cameraId, stream) => {
        const cam = liveCameras.get(cameraId);
        if (!cam) return;
        cam.stream = stream;
        cam.videoEl.srcObject = stream;
        cam.videoEl.play().catch(() => {});
        renderCameraRail();
      },
      onCameraLeft: (msg) => {
        const cam = liveCameras.get(msg.cameraId);
        if (cam?.videoEl) cam.videoEl.srcObject = null;
        liveCameras.delete(msg.cameraId);
        if (selectedCamId === msg.cameraId) selectedCamId = null;
        renderCameraRail();
        renderPoseInspector();
        toast('A camera disconnected');
      },
      onPoseUpdate: (msg) => {
        const cam = liveCameras.get(msg.cameraId);
        if (!cam || cam.manualOverride) return;
        const pose = msg.pose || {};
        if (autoMarkerCalib && pose.marker && pose.marker.position) {
          cam.position = pose.marker.position;
          cam.rotation = pose.marker.rotation;
          cam.fov = pose.fov || cam.fov;
          cam.calibrationStatus = 'marker-locked';
          cam.lastMarker = pose.marker;
        } else if (pose.imu) {
          cam.rotation = pose.imu;
          cam.calibrationStatus = 'imu-active';
        }
        if (msg.meta?.resolution) cam.resolution = msg.meta.resolution;
      },
    });
    signaling.connect({ role: 'hub', roomId, create: true });
  }

  // ==================== QR Join Modal & Export Modal ====================
  async function fetchNetworkInfo() {
    const hasLocal = signaling?.transport === 'ws' ? true : await detectLocalBackend();
    if (!hasLocal) {
      networkInfo = null;
      return;
    }
    try {
      const res = await fetch('/api/network-info');
      if (res.ok) networkInfo = await res.json();
    } catch {
      networkInfo = null;
    }
  }

  async function openQrModal() {
    if (mode !== 'live') {
      switchMode('live');
    }
    ensureLiveSignaling();
    await fetchNetworkInfo();

    const baseUrl = networkInfo?.recommendedCameraUrl || location.origin;
    const joinUrl = `${baseUrl}/#/camera?room=${encodeURIComponent(roomId)}`;
    let qrSvg = '';
    if (networkInfo) {
      const qrSvgRes = await fetch(`/api/qr?text=${encodeURIComponent(joinUrl)}`).catch(() => null);
      if (qrSvgRes && qrSvgRes.ok) {
        qrSvg = await qrSvgRes.text();
      }
    }
    if (!qrSvg) {
      try {
        qrSvg = await QRCode.toString(joinUrl, {
          type: 'svg',
          margin: 1,
          errorCorrectionLevel: 'M',
          color: { dark: '#0b0e11', light: '#ffffff' },
        });
      } catch {
        qrSvg = '';
      }
    }

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card">
        <div class="modal-head">
          <h2>Connect Phone Camera</h2>
          <button class="btn btn-icon btn-sm" id="modal-close"><i data-lucide="x" style="width:14px;height:14px;"></i></button>
        </div>
        <div class="modal-body">
          <div class="qr-frame">${qrSvg || '<span style="color:#111;font-size:12px;">QR unavailable</span>'}</div>
          <div style="text-align:center;">
            <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.08em;">Room Code</div>
            <div class="mono" style="font-size:22px;font-weight:700;letter-spacing:0.12em;color:var(--accent-amber);">${roomId}</div>
          </div>
          <div class="url-copy-box">
            <input class="text-input mono" id="qr-url-input" readonly value="${joinUrl}" />
            <button class="btn" id="btn-copy-qr-url"><i data-lucide="copy" style="width:13px;height:13px;"></i> Copy</button>
          </div>
          <div class="info-note">
            ${
              networkInfo
                ? 'Scan with any phone on the <strong>same Wi-Fi / hotspot</strong>. Any number of phones can join to increase 3D resolution.'
                : '<strong>Serverless WebRTC (P2P):</strong> Scan with any phone over Wi-Fi or mobile data. Video streams directly phone-to-hub with zero backend needed.'
            }
            ${
              networkInfo?.httpsUrl
                ? '<br/>If prompted about the local certificate, tap <em>Advanced → Proceed</em> once so camera &amp; orientation sensors unlock.'
                : ''
            }
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button class="btn" id="btn-modal-marker">Open Calibration Marker</button>
            <button class="btn btn-primary" id="btn-modal-done">Done</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    createIcons({ icons: { X, Copy }, root: backdrop });

    const close = () => backdrop.remove();
    backdrop.querySelector('#modal-close').addEventListener('click', close);
    backdrop.querySelector('#btn-modal-done').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#btn-copy-qr-url').addEventListener('click', () => {
      navigator.clipboard?.writeText(joinUrl);
      toast('Join link copied');
    });
    backdrop.querySelector('#btn-modal-marker').addEventListener('click', () => {
      close();
      navigate('/marker');
    });
  }

  function openExportModal() {
    if (!lastMeshResult || lastMeshResult.positions.length === 0) {
      toast('No reconstructed 3D geometry yet');
      return;
    }
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card" style="max-width:380px;">
        <div class="modal-head">
          <h2>Export 3D Reconstruction</h2>
          <button class="btn btn-icon btn-sm" id="exp-close"><i data-lucide="x" style="width:14px;height:14px;"></i></button>
        </div>
        <div class="modal-body">
          <div class="metric-grid">
            <div class="metric-cell">
              <div class="m-label">Mesh Vertices</div>
              <div class="m-val">${(lastMeshResult.positions.length / 3).toLocaleString()}</div>
            </div>
            <div class="metric-cell">
              <div class="m-label">Triangles</div>
              <div class="m-val">${(lastMeshResult.indices.length / 3).toLocaleString()}</div>
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <button class="btn btn-primary" id="btn-dl-obj">Download Surface Mesh (.OBJ)</button>
            <button class="btn btn-cyan" id="btn-dl-ply">Download Mesh + Colors (.PLY)</button>
            <button class="btn" id="btn-dl-cloud-ply">Download Fused Point Cloud (.PLY)</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    createIcons({ icons: { X }, root: backdrop });

    const close = () => backdrop.remove();
    backdrop.querySelector('#exp-close').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#btn-dl-obj').addEventListener('click', () => {
      exportToOBJ(lastMeshResult, `meshsync-${roomId.toLowerCase()}.obj`);
      toast('Exported .OBJ mesh');
      close();
    });
    backdrop.querySelector('#btn-dl-ply').addEventListener('click', () => {
      exportToPLY(lastMeshResult, `meshsync-${roomId.toLowerCase()}.ply`);
      toast('Exported .PLY mesh');
      close();
    });
    backdrop.querySelector('#btn-dl-cloud-ply').addEventListener('click', () => {
      exportToPLY(
        { positions: lastMeshResult.cloudPositions, colors: lastMeshResult.cloudColors, indices: null },
        `meshsync-cloud-${roomId.toLowerCase()}.ply`
      );
      toast('Exported fused point cloud (.PLY)');
      close();
    });
  }

  // ==================== Mode Switch & Controls Wiring ====================
  function switchMode(newMode) {
    mode = newMode;
    selectedCamId = null;
    voxelGrid.clear();

    container.querySelectorAll('#mode-switcher button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });

    const isSim = mode === 'simulator';
    container.querySelector('#sim-scene-row').style.display = isSim ? 'flex' : 'none';
    container.querySelector('#hybrid-depth-row').style.display = isSim ? 'flex' : 'none';
    container.querySelector('#hub-status-label').textContent = isSim ? 'SIM' : 'HUB';
    container.querySelector('#hub-status-dot').className = `status-dot ${isSim ? 'ok' : 'warn'}`;

    if (isSim) {
      if (sim.cameras.length > 0) selectedCamId = sim.cameras[0].id;
    } else {
      ensureLiveSignaling();
    }

    renderCameraRail();
    renderPoseInspector();
    runReconstructionStep(true);
  }

  container.querySelectorAll('#mode-switcher button').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });

  container.querySelectorAll('#render-mode-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      renderMode = btn.dataset.render;
      container.querySelectorAll('#render-mode-tabs button').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      applyRenderModeVisibility();
    });
  });

  container.querySelectorAll('[data-overlay]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.overlay;
      overlays[k] = !overlays[k];
      btn.classList.toggle('active-cyan', overlays[k]);
      updateCameraGizmos(getActiveCameraList(), lastMeshResult?.rays);
    });
  });

  container.querySelector('#btn-toggle-rail').addEventListener('click', () => {
    railCollapsed = !railCollapsed;
    if (!railCollapsed && window.innerWidth <= 760 && !inspectorCollapsed) {
      inspectorCollapsed = true;
      container.querySelector('#hub-body').classList.add('inspector-collapsed');
      container.querySelector('#inspector-panel').classList.add('collapsed');
    }
    container.querySelector('#hub-body').classList.toggle('rail-collapsed', railCollapsed);
    container.querySelector('#camera-rail').classList.toggle('collapsed', railCollapsed);
    setTimeout(resizeViewport, 40);
  });

  container.querySelector('#btn-toggle-inspector').addEventListener('click', () => {
    inspectorCollapsed = !inspectorCollapsed;
    if (!inspectorCollapsed && window.innerWidth <= 760 && !railCollapsed) {
      railCollapsed = true;
      container.querySelector('#hub-body').classList.add('rail-collapsed');
      container.querySelector('#camera-rail').classList.add('collapsed');
    }
    container.querySelector('#hub-body').classList.toggle('inspector-collapsed', inspectorCollapsed);
    container.querySelector('#inspector-panel').classList.toggle('collapsed', inspectorCollapsed);
    setTimeout(resizeViewport, 40);
  });

  container.querySelector('#btn-add-cam-top').addEventListener('click', () => {
    if (mode === 'simulator') {
      if (sim.cameras.length >= 8) {
        toast('Simulator cap: 8 virtual cameras');
        return;
      }
      const added = sim.addVirtualCamera();
      selectedCamId = added.id;
      renderCameraRail();
      renderPoseInspector();
      runReconstructionStep(true);
      toast(`Added ${added.label}`);
    } else {
      openQrModal();
    }
  });

  container.querySelector('#btn-open-qr').addEventListener('click', openQrModal);
  container.querySelector('#btn-empty-qr').addEventListener('click', openQrModal);
  container.querySelector('#btn-empty-sim').addEventListener('click', () => switchMode('simulator'));
  container.querySelector('#btn-open-marker').addEventListener('click', () => navigate('/marker'));
  container.querySelector('#btn-export-mesh').addEventListener('click', openExportModal);

  container.querySelector('#btn-play-pause').addEventListener('click', () => {
    running = !running;
    const btn = container.querySelector('#btn-play-pause');
    btn.classList.toggle('active', running);
    container.querySelector('#play-pause-label').textContent = running ? 'Live' : 'Paused';
  });

  container.querySelector('#btn-clear-mesh').addEventListener('click', () => {
    voxelGrid.clear();
    runReconstructionStep(false);
    toast('Voxel grid cleared');
  });

  container.querySelector('#btn-reset-view').addEventListener('click', () => {
    camera.position.set(4.6, 3.6, 5.4);
    controls.target.set(0, 0.45, -0.35);
    controls.update();
  });

  container.querySelector('#sim-scene-select').addEventListener('change', (e) => {
    sim.buildScene(e.target.value);
    voxelGrid.clear();
    runReconstructionStep(true);
    toast(`Loaded scene: ${e.target.options[e.target.selectedIndex].text}`);
  });

  container.querySelector('#toggle-hybrid-depth').addEventListener('click', (e) => {
    useHybridDepth = !useHybridDepth;
    e.currentTarget.classList.toggle('on', useHybridDepth);
    voxelGrid.clear();
    runReconstructionStep(true);
    toast(useHybridDepth ? 'Fast depth assist enabled' : 'Pure pixel-matching stereo enabled');
  });

  container.querySelector('#toggle-marker-lock').addEventListener('click', (e) => {
    autoMarkerCalib = !autoMarkerCalib;
    e.currentTarget.classList.toggle('on', autoMarkerCalib);
  });

  container.querySelector('#toggle-accumulate').addEventListener('click', (e) => {
    accumulate = !accumulate;
    e.currentTarget.classList.toggle('on', accumulate);
  });

  container.querySelector('#range-marker-cm').addEventListener('input', (e) => {
    markerSizeCm = Number(e.target.value);
    container.querySelector('#val-marker-cm').textContent = `${markerSizeCm} cm`;
    if (signaling && mode === 'live') {
      signaling.sendCalibrationPulse({ markerSizeCm });
    }
  });

  container.querySelector('#btn-recalibrate').addEventListener('click', () => {
    if (mode === 'live') {
      for (const c of liveCameras.values()) c.manualOverride = false;
      signaling?.sendCalibrationPulse({ markerSizeCm });
    }
    runReconstructionStep(true);
    toast('Re-calibration triggered across all cameras');
  });

  container.querySelector('#range-stride').addEventListener('input', (e) => {
    gridStride = Number(e.target.value);
    container.querySelector('#val-stride').textContent = `${gridStride}px`;
  });

  container.querySelector('#range-edge').addEventListener('input', (e) => {
    maxEdgeLen = Number(e.target.value);
    container.querySelector('#val-edge').textContent = `${maxEdgeLen.toFixed(2)}m`;
  });

  container.querySelector('#range-voxel').addEventListener('input', (e) => {
    voxelSize = Number(e.target.value);
    container.querySelector('#val-voxel').textContent = `${voxelSize.toFixed(2)}m`;
    voxelGrid.setVoxelSize(voxelSize);
  });

  container.querySelector('#range-splat-size').addEventListener('input', (e) => {
    splatSize = Number(e.target.value);
    container.querySelector('#val-splat').textContent = `${splatSize.toFixed(1)}×`;
    splatMat.uniforms.uScale.value = splatSize;
  });

  // Initial load
  selectedCamId = sim.cameras[0]?.id || null;
  renderCameraRail();
  renderPoseInspector();
  runReconstructionStep(true);

  // Main render loop (smooth 60fps Three.js orbit) + CV reconstruction timer
  let rafId = 0;
  function animate() {
    rafId = requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  }
  animate();

  const cvTimer = setInterval(() => {
    if (!running) return;
    runReconstructionStep(false);
    // Refresh camera rail pose text quietly without destroying video elements
    const cams = getActiveCameraList();
    for (const cam of cams) {
      const card = container.querySelector(`[data-thumb-slot="${cam.id}"]`)?.closest('.cam-card');
      if (!card) continue;
      const strip = card.querySelector('.cam-pose-strip');
      if (strip) {
        strip.innerHTML = `<span>X:${cam.position.x.toFixed(1)} Y:${cam.position.y.toFixed(1)} Z:${cam.position.z.toFixed(1)}</span><span>Y:${Math.round(cam.rotation.yaw)}°</span>`;
      }
    }
  }, 550);

  return () => {
    cancelAnimationFrame(rafId);
    clearInterval(cvTimer);
    ro.disconnect();
    controls.dispose();
    clearGroup(frustumGroup);
    clearGroup(baselineGroup);
    clearGroup(rayGroup);
    meshGeo.dispose();
    meshMat.dispose();
    wireMat.dispose();
    depthMat.dispose();
    cloudGeo.dispose();
    cloudMat.dispose();
    splatMat.dispose();
    renderer.dispose();
    sim.dispose();
    if (signaling) {
      signaling.disconnect();
      signaling = null;
    }
  };
}
