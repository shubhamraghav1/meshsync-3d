/**
 * Built-in Multi-Camera 3D Scene Simulator.
 *
 * Renders an actual textured 3D scene from N virtual cameras (2, 3, 4, 5, 6+)
 * including a physical ArUco calibration marker on the floor plane, reads back
 * real RGBA pixel frames (plus optional depth buffer for fast real-time preview),
 * and feeds them through the exact same ArUco detector & 3D mesh reconstruction
 * engine used by live WebRTC phone streams.
 */
import * as THREE from 'three';
import { drawMarkerToCanvas, detectMarkers } from './arucoDetector.js';
import { lookAtMat3, mat3ToEulerYXZ, eulerYXZToMat3 } from './math3d.js';

export const SIM_SCENES = [
  { id: 'studio', label: 'Studio Workbench' },
  { id: 'sculpture', label: 'Sculpture Pedestal' },
  { id: 'room', label: 'Architectural Corner' },
];

function createProceduralTexture(kind) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');

  if (kind === 'checker') {
    ctx.fillStyle = '#333b45';
    ctx.fillRect(0, 0, 256, 256);
    const sz = 32;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        ctx.fillStyle = (x + y) % 2 === 0 ? '#3c4552' : '#262c34';
        ctx.fillRect(x * sz, y * sz, sz, sz);
      }
    }
    // Fine speckles for stereo texture matching
    for (let i = 0; i < 600; i++) {
      ctx.fillStyle = `rgba(255,255,255,${(Math.random() * 0.08).toFixed(3)})`;
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
    }
  } else if (kind === 'wood') {
    ctx.fillStyle = '#8b5e3c';
    ctx.fillRect(0, 0, 256, 256);
    for (let y = 0; y < 256; y += 2) {
      const shade = Math.sin(y * 0.14) * 18 + Math.random() * 14 - 7;
      ctx.fillStyle = `rgb(${139 + shade}, ${94 + shade * 0.7}, ${60 + shade * 0.5})`;
      ctx.fillRect(0, y, 256, 2);
    }
  } else if (kind === 'stone') {
    ctx.fillStyle = '#9aa1aa';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 1400; i++) {
      const v = 120 + Math.floor(Math.random() * 80);
      ctx.fillStyle = `rgba(${v},${v + 2},${v + 5},0.35)`;
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 4 + Math.random() * 6, 4 + Math.random() * 6);
    }
  } else if (kind === 'terracotta') {
    ctx.fillStyle = '#c86a43';
    ctx.fillRect(0, 0, 256, 256);
    for (let y = 0; y < 256; y += 32) {
      ctx.fillStyle = '#7e3f28';
      ctx.fillRect(0, y, 256, 2);
      const offset = (y / 32) % 2 === 0 ? 0 : 32;
      for (let x = offset; x < 256; x += 64) {
        ctx.fillRect(x, y, 2, 32);
      }
    }
    for (let i = 0; i < 600; i++) {
      ctx.fillStyle = `rgba(255,220,190,${(Math.random() * 0.12).toFixed(3)})`;
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 3, 3);
    }
  } else if (kind === 'cobalt') {
    ctx.fillStyle = '#2d6ea3';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 400; i++) {
      ctx.fillStyle = i % 2 === 0 ? 'rgba(130,205,255,0.22)' : 'rgba(18,45,74,0.28)';
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 12, 6);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class MultiCameraSimulator {
  constructor(options = {}) {
    this.frameWidth = options.frameWidth || 160;
    this.frameHeight = options.frameHeight || 120;
    this.thumbWidth = options.thumbWidth || 240;
    this.thumbHeight = options.thumbHeight || 180;
    this.markerSizeMeters = options.markerSizeMeters || 0.36;
    this.sceneId = options.sceneId || 'studio';

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#131820');
    this.scene.fog = new THREE.Fog('#131820', 8, 22);

    this.simCanvas = document.createElement('canvas');
    this.simCanvas.width = this.frameWidth;
    this.simCanvas.height = this.frameHeight;

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.simCanvas,
      antialias: true,
      preserveDrawingBuffer: true,
    });
    this.renderer.setSize(this.frameWidth, this.frameHeight, false);
    this.renderer.setPixelRatio(1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    // Reusable depth-read render target & material
    this.depthMat = new THREE.MeshBasicMaterial({ colorWrite: true });
    this.depthRenderTarget = new THREE.WebGLRenderTarget(this.frameWidth, this.frameHeight, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
    });
    this.depthShaderMat = new THREE.ShaderMaterial({
      uniforms: {
        uNear: { value: 0.1 },
        uFar: { value: 12.0 },
      },
      vertexShader: `
        varying float vViewZ;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vViewZ = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform float uNear;
        uniform float uFar;
        varying float vViewZ;
        void main() {
          float norm = clamp(vViewZ / uFar, 0.0, 1.0);
          float hi = floor(norm * 255.0) / 255.0;
          float lo = fract(norm * 255.0);
          gl_FragColor = vec4(hi, lo, norm, 1.0);
        }
      `,
    });

    this.contentGroup = new THREE.Group();
    this.scene.add(this.contentGroup);

    this.textures = {
      checker: createProceduralTexture('checker'),
      wood: createProceduralTexture('wood'),
      stone: createProceduralTexture('stone'),
      terracotta: createProceduralTexture('terracotta'),
      cobalt: createProceduralTexture('cobalt'),
    };
    this.textures.checker.repeat.set(4, 4);

    // Base lighting
    const hemi = new THREE.HemisphereLight('#d6e6f5', '#2a2f36', 1.3);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight('#fff2df', 1.8);
    key.position.set(3.5, 5.5, 3.0);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight('#7cc7f8', 0.9);
    rim.position.set(-4.0, 3.0, -3.5);
    this.scene.add(rim);

    // Floor + ArUco calibration marker
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 14),
      new THREE.MeshStandardMaterial({ map: this.textures.checker, roughness: 0.85, metalness: 0.05 })
    );
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    this.markerCanvas = document.createElement('canvas');
    drawMarkerToCanvas(this.markerCanvas, 0, 256, 1);
    const markerTex = new THREE.CanvasTexture(this.markerCanvas);
    markerTex.magFilter = THREE.NearestFilter;
    markerTex.colorSpace = THREE.SRGBColorSpace;
    const totalMarkerSize = this.markerSizeMeters * (8 / 6); // includes 1-cell white quiet zone
    this.markerMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(totalMarkerSize, totalMarkerSize),
      new THREE.MeshBasicMaterial({ map: markerTex })
    );
    this.markerMesh.rotation.x = -Math.PI / 2;
    this.markerMesh.position.y = 0.004;
    this.scene.add(this.markerMesh);

    this.cameras = [];
    this.virtualCam = new THREE.PerspectiveCamera(56, this.frameWidth / this.frameHeight, 0.1, 24);
    this.pixelBuf = new Uint8ClampedArray(this.frameWidth * this.frameHeight * 4);
    this.depthBuf = new Uint8Array(this.frameWidth * this.frameHeight * 4);

    this.buildScene(this.sceneId);
    this.initDefaultCameras(2);
  }

  buildScene(sceneId) {
    this.sceneId = sceneId;
    while (this.contentGroup.children.length > 0) {
      const ch = this.contentGroup.children[0];
      this.contentGroup.remove(ch);
      if (ch.geometry) ch.geometry.dispose();
    }

    const addBox = (w, h, d, x, y, z, mat, ry = 0) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(x, y, z);
      m.rotation.y = ry;
      this.contentGroup.add(m);
      return m;
    };

    const woodMat = new THREE.MeshStandardMaterial({ map: this.textures.wood, roughness: 0.72 });
    const stoneMat = new THREE.MeshStandardMaterial({ map: this.textures.stone, roughness: 0.8 });
    const terraMat = new THREE.MeshStandardMaterial({ map: this.textures.terracotta, roughness: 0.68 });
    const cobaltMat = new THREE.MeshStandardMaterial({ map: this.textures.cobalt, roughness: 0.42, metalness: 0.15 });
    const amberMat = new THREE.MeshStandardMaterial({ color: '#e69b3a', roughness: 0.38, metalness: 0.25 });

    if (sceneId === 'studio') {
      // Positioned cleanly around the calibration marker at origin
      // Table/blocks behind and flanking origin
      addBox(1.5, 0.52, 0.85, 0, 0.26, -0.95, woodMat, 0.08);
      // Monitor/panel on desk
      addBox(0.75, 0.48, 0.06, -0.18, 0.78, -1.08, stoneMat, 0.18);
      // Amber speaker / lamp cube
      addBox(0.28, 0.42, 0.26, 0.48, 0.73, -0.92, amberMat, -0.2);
      // Cylindrical vessel
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.19, 0.58, 24), cobaltMat);
      cyl.position.set(-0.92, 0.29, -0.45);
      this.contentGroup.add(cyl);
      // Terracotta crate on right side
      addBox(0.56, 0.56, 0.56, 0.96, 0.28, -0.25, terraMat, -0.35);
      // Small foreground-side prism
      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.45, 20), amberMat);
      cone.position.set(0.75, 0.225, 0.68);
      this.contentGroup.add(cone);
    } else if (sceneId === 'sculpture') {
      // Central plinth + multi-faceted hero sculpture
      addBox(0.78, 0.42, 0.78, 0, 0.21, -0.82, stoneMat);
      const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.3, 0.095, 72, 16), amberMat);
      knot.position.set(0, 0.85, -0.82);
      this.contentGroup.add(knot);
      // Flanking columns
      for (const side of [-1, 1]) {
        const col = new THREE.Mesh(
          new THREE.CylinderGeometry(0.14, 0.16, 1.05, 18),
          side < 0 ? cobaltMat : terraMat
        );
        col.position.set(side * 0.95, 0.525, -0.45);
        this.contentGroup.add(col);
        const cap = new THREE.Mesh(new THREE.SphereGeometry(0.17, 20, 14), stoneMat);
        cap.position.set(side * 0.95, 1.18, -0.45);
        this.contentGroup.add(cap);
      }
      // Arch behind
      addBox(2.2, 0.18, 0.24, 0, 1.38, -1.35, stoneMat);
      addBox(0.26, 1.38, 0.26, -0.96, 0.69, -1.35, terraMat);
      addBox(0.26, 1.38, 0.26, 0.96, 0.69, -1.35, cobaltMat);
    } else {
      // Architectural Room Corner
      addBox(3.4, 2.2, 0.16, 0, 1.1, -1.65, stoneMat);
      addBox(0.16, 2.2, 3.2, -1.65, 1.1, -0.1, terraMat);
      // Couch / bench along back wall
      addBox(1.8, 0.42, 0.68, -0.25, 0.21, -1.15, cobaltMat);
      addBox(1.8, 0.45, 0.18, -0.25, 0.64, -1.42, cobaltMat);
      // Low coffee table
      addBox(1.1, 0.34, 0.56, 0.15, 0.17, -0.35, woodMat);
      // Side lamp tower
      const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 0.92, 18), amberMat);
      lampBase.position.set(1.05, 0.46, -1.1);
      this.contentGroup.add(lampBase);
      // Wall art block
      addBox(0.95, 0.65, 0.06, 0.35, 1.35, -1.54, amberMat);
    }

    // Subtle marker placement for studio/sculpture/room
    this.markerMesh.position.set(0, 0.005, 0.28);
  }

  initDefaultCameras(count = 2) {
    this.cameras = [];
    for (let i = 0; i < count; i++) {
      this.addVirtualCamera();
    }
    this.relayoutCamerasOnArc();
  }

  relayoutCamerasOnArc() {
    const n = this.cameras.length;
    const radius = 2.65;
    const target = { x: 0, y: 0.45, z: -0.35 };
    const startAngle = n <= 2 ? -34 : n === 3 ? -52 : -135;
    const endAngle = n <= 2 ? 34 : n === 3 ? 52 : 135;

    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0.5 : i / (n - 1);
      const deg = startAngle + (endAngle - startAngle) * t;
      const rad = (deg * Math.PI) / 180;
      const cam = this.cameras[i];
      cam.position = {
        x: Math.sin(rad) * radius,
        y: 1.18 + (i % 2 === 0 ? 0.16 : -0.06),
        z: Math.cos(rad) * radius - 0.15,
      };
      const R = lookAtMat3(cam.position, target);
      cam.rotation = mat3ToEulerYXZ(R);
      cam.fov = 56;
    }
  }

  addVirtualCamera() {
    const idx = this.cameras.length + 1;
    const id = `sim-${idx}`;
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = this.thumbWidth;
    thumbCanvas.height = this.thumbHeight;

    const cam = {
      id,
      label: `SIM-${String(idx).padStart(2, '0')}`,
      source: 'simulator',
      position: { x: 1.6, y: 1.25, z: 2.3 },
      rotation: { yaw: 28, pitch: -18, roll: 0 },
      fov: 56,
      calibrationStatus: 'marker-locked',
      markerDetections: [],
      thumbCanvas,
      lastImageData: null,
      lastDepthData: null,
      fps: 30,
      resolution: `${this.frameWidth}×${this.frameHeight}`,
    };
    this.cameras.push(cam);
    if (this.cameras.length > 2) {
      this.relayoutCamerasOnArc();
    }
    return cam;
  }

  removeVirtualCamera(id) {
    if (this.cameras.length <= 2) return false;
    this.cameras = this.cameras.filter((c) => c.id !== id);
    return true;
  }

  /**
   * Render each virtual camera to read actual pixel buffers + depth map.
   * Uses real ArUco detection on frames when runMarkerCheck is true.
   */
  captureAll(options = {}) {
    const { runMarkerCheck = false, useHybridDepth = true } = options;
    const gl = this.renderer.getContext();
    const w = this.frameWidth;
    const h = this.frameHeight;

    const results = [];

    for (const cam of this.cameras) {
      this.virtualCam.fov = cam.fov || 56;
      this.virtualCam.aspect = w / h;
      this.virtualCam.updateProjectionMatrix();
      this.virtualCam.position.set(cam.position.x, cam.position.y, cam.position.z);

      const R = eulerYXZToMat3(cam.rotation.yaw, cam.rotation.pitch, cam.rotation.roll);
      const m4 = new THREE.Matrix4().set(
        R[0], R[1], R[2], 0,
        R[3], R[4], R[5], 0,
        R[6], R[7], R[8], 0,
        0, 0, 0, 1
      );
      this.virtualCam.quaternion.setFromRotationMatrix(m4);
      this.virtualCam.updateMatrixWorld(true);

      // 1) Color pass
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.virtualCam);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.pixelBuf);

      // Flip vertically from WebGL bottom-up into standard top-down ImageData
      const flipped = new Uint8ClampedArray(w * h * 4);
      const rowBytes = w * 4;
      for (let y = 0; y < h; y++) {
        const srcStart = (h - 1 - y) * rowBytes;
        const dstStart = y * rowBytes;
        flipped.set(this.pixelBuf.subarray(srcStart, srcStart + rowBytes), dstStart);
      }
      const imageData = new ImageData(flipped, w, h);
      cam.lastImageData = imageData;

      // Update thumbnail canvas
      const tCtx = cam.thumbCanvas.getContext('2d');
      tCtx.drawImage(this.simCanvas, 0, 0, this.thumbWidth, this.thumbHeight);

      // Optional live marker detection check on the rendered simulator frame
      if (runMarkerCheck) {
        const dets = detectMarkers(imageData, {
          fovDeg: cam.fov,
          markerSizeMeters: this.markerSizeMeters,
        });
        cam.markerDetections = dets;
        if (dets.length > 0 && dets[0].pose) {
          cam.calibrationStatus = 'marker-locked';
          // Draw detected quad onto thumbnail
          tCtx.strokeStyle = '#34d399';
          tCtx.lineWidth = 2;
          tCtx.beginPath();
          const sx = this.thumbWidth / w;
          const sy = this.thumbHeight / h;
          const corners = dets[0].corners;
          tCtx.moveTo(corners[0].x * sx, corners[0].y * sy);
          for (let k = 1; k < 4; k++) tCtx.lineTo(corners[k].x * sx, corners[k].y * sy);
          tCtx.closePath();
          tCtx.stroke();
        } else {
          cam.calibrationStatus = 'imu-active';
        }
      }

      // 2) Optional geometric depth assist for crisp high-FPS simulator preview
      let depthHint = null;
      if (useHybridDepth) {
        const prevOverride = this.scene.overrideMaterial;
        const prevBg = this.scene.background;
        this.scene.overrideMaterial = this.depthShaderMat;
        this.scene.background = new THREE.Color('#ffffff');
        this.renderer.setRenderTarget(this.depthRenderTarget);
        this.renderer.render(this.scene, this.virtualCam);
        this.renderer.readRenderTargetPixels(this.depthRenderTarget, 0, 0, w, h, this.depthBuf);
        this.renderer.setRenderTarget(null);
        this.scene.overrideMaterial = prevOverride;
        this.scene.background = prevBg;

        depthHint = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
          const srcY = h - 1 - y;
          for (let x = 0; x < w; x++) {
            const p = (srcY * w + x) * 4;
            const normD = this.depthBuf[p] / 255.0 + this.depthBuf[p + 1] / (255.0 * 255.0);
            depthHint[y * w + x] = normD * 12.0;
          }
        }
      }

      results.push({
        id: cam.id,
        label: cam.label,
        position: cam.position,
        rotation: cam.rotation,
        fov: cam.fov,
        imageData,
        depthHint,
      });
    }

    return results;
  }

  dispose() {
    this.renderer.dispose();
    this.depthRenderTarget.dispose();
    this.depthShaderMat.dispose();
    Object.values(this.textures).forEach((t) => t.dispose());
  }
}
