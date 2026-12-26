# MeshSync 3D

**Scalable real-time multi-camera 3D mesh reconstruction PWA & WebRTC hub.**

Connect 2, 3, 4, or more phone cameras at different angles and orientations around an object or room. A central **Hub** (a 3rd phone, tablet, or laptop) receives all live camera streams over WebRTC, computes each camera's relative distance and orientation via **ArUco fiducial marker pose estimation** and **IMU orientation telemetry** (with manual override), and fuses the multi-view footage into a live interactive **3D mesh / point cloud** you can inspect and export as `.OBJ` or `.PLY`.

---

## Deploy to Netlify (Recommended — Automatic HTTPS, Zero Backend!)

MeshSync 3D automatically switches to **serverless PeerJS WebRTC signaling** on static hosts like Netlify. Netlify serves the app over trusted **HTTPS** (no certificate warnings on phones!), and camera video streams directly phone-to-hub over peer-to-peer WebRTC.

**Option A — Drag & Drop (`dist/` folder):**
1. Run `npm install && npm run build` (or unzip the prebuilt `meshsync-3d-netlify-dist.zip`).
2. Go to **https://app.netlify.com/drop** and drag the `dist` folder onto the page.
3. Open your live `https://<site>.netlify.app` URL on your Hub device, switch to **Live Hub**, click **Join Phone**, and scan the QR code from 2, 3, 4+ phones!

**Option B — Connect GitHub to Netlify:**
1. Push this repo to GitHub and import it in Netlify.
2. `netlify.toml` is already configured (`command = "npm run build"`, `publish = "dist"`, SPA redirects, and camera/motion `Permissions-Policy` headers).

---

## Local / Offline LAN Quick Start

```bash
npm install
npm run start
```

This builds the PWA and starts both:
- **HTTP server** on port `3000` (local desktop/simulator access)
- **HTTPS server** on port `3443` (auto-generated self-signed TLS cert with your LAN IP — required by mobile browsers for camera and orientation sensor access)

Open `http://localhost:3000` on your Hub device.

---

## Architecture

- **`server/index.js` & `server/certs.js`** — Express + WebSocket (`ws`) multi-room signaling server with automatic LAN IP discovery, QR SVG generation (`/api/qr`), and self-signed HTTPS cert generation via `openssl`.
- **`src/engine/math3d.js`** — Consistent right-handed Y-up (Three.js `-Z` forward) camera geometry, `DeviceOrientationEvent` → world Euler conversion, epipolar line projection, and least-squares N-view triangulation.
- **`src/engine/arucoDetector.js`** — Zero-dependency 4×4 ArUco marker generator, integral-image adaptive threshold detector, and planar homography PnP 6-DoF pose estimator.
- **`src/engine/stereoMatcher.js`** — Multi-view RGB+ZNCC plane-sweep stereo matching, N-view consensus verification, incremental `VoxelFusionGrid`, and discontinuity-pruned 3D surface meshing.
- **`src/engine/simulator.js`** — Built-in offscreen Three.js multi-camera renderer (`Studio Workbench`, `Sculpture Pedestal`, `Architectural Corner`) with 2–8 dynamically scalable virtual cameras feeding real pixel frames through the CV pipeline.
- **`src/net/signaling.js`** — Star-topology WebRTC manager where any number of Camera Nodes (`CAM-01`, `CAM-02`, …, `CAM-N`) can join or disconnect without interrupting other streams.
- **`src/views/hubView.js`** — Full 3D Server Hub console with OrbitControls, camera frustums, inter-camera baselines, triangulation rays, 4 render modes (`Mesh`, `Wire`, `Points`, `Depth`), QR join modal, and `.OBJ`/`.PLY` export.
- **`src/views/cameraView.js`** — Mobile-first Camera Node PWA (`/#/camera?room=MS-XXXX`) with rear camera streaming, live local ArUco detection box overlay, iOS 13+ IMU permission handling, torch toggle, and telemetry reporting.
- **`src/views/markerView.js`** — Printable/scannable calibration marker sheet (`/#/marker`).

---

## Using with Real Phones (Phone 1, Phone 2, …, Phone N + Hub)

1. Connect all phones to the **same Wi-Fi network or mobile hotspot**.
2. Start the server (`npm run start`) on your laptop — or on an Android phone via [Termux](https://termux.dev/) (`pkg install nodejs openssl && npm install && npm run start`).
3. Open the **Hub Console** on the server/3rd phone and switch to **Live Hub**.
4. Click **Marker** and display/print **Origin Marker ID 0** flat near the center of the scene. Set **Marker Size (cm)** in the Hub to match its printed black border width.
5. Click **Join Phone** to show the QR code.
6. Scan the QR code with **Phone 1**, **Phone 2**, and any additional phones (accept the local HTTPS certificate warning once so camera + IMU permissions unlock).
7. Aim each phone at the scene so it sees Marker 0 (or adjust pose manually in the Hub inspector). As you add more phones from different angles, coverage %, triangle count, and reconstruction accuracy increase live.

---

## Environment Variables

- `PORT` (default `3000`) — HTTP port
- `HTTPS_PORT` (default `3443`) — HTTPS port for mobile camera access
- `DISABLE_HTTPS=1` — Disable TLS server (for running behind your own reverse proxy)

---

## Note on Simulator Modes

The **Simulator** ships with two modes inside the inspector:
- **Fast Depth Assist (On by default):** Uses real virtual-camera color frames + rendered depth buffers for silky real-time meshing so you can interactively scale from 2 to 8 cameras and inspect frustums, baselines, triangulation rays, and pose overrides.
- **Pure Pixel-Matching Stereo (Toggle off):** Disables depth assist and runs full CPU-based RGB+ZNCC epipolar plane-sweep stereo matching purely from the camera RGB pixels (exact same path used for live phone WebRTC streams).
