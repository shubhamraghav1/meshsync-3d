/**
 * Lightweight 3D math, camera geometry, IMU orientation conversion,
 * and multi-view triangulation utilities using a consistent right-handed
 * Y-up world frame (Three.js convention: camera looks along local -Z).
 */

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;

export function vec3(x = 0, y = 0, z = 0) {
  return { x, y, z };
}

export function add3(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub3(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale3(a, s) {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function dot3(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross3(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function len3(a) {
  return Math.hypot(a.x, a.y, a.z);
}

export function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function norm3(a) {
  const l = Math.hypot(a.x, a.y, a.z);
  if (l < 1e-12) return { x: 0, y: 0, z: 0 };
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}

/**
 * Column-major or row-major? Here Mat3 is row-major flat length-9 array:
 * [ m00, m01, m02,
 *   m10, m11, m12,
 *   m20, m21, m22 ]
 */
export function mulMat3Vec3(m, v) {
  return {
    x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
    y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
    z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
  };
}

export function mulMat3TVec3(m, v) {
  return {
    x: m[0] * v.x + m[3] * v.y + m[6] * v.z,
    y: m[1] * v.x + m[4] * v.y + m[7] * v.z,
    z: m[2] * v.x + m[5] * v.y + m[8] * v.z,
  };
}

export function mulMat3(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

export function transpose3(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/**
 * Build camera-to-world rotation matrix (row-major 3x3) from YXZ Euler degrees
 * (matches Three.js Euler(pitch, yaw, roll, 'YXZ')).
 * Yaw rotates around Y, pitch around local X (up/down), roll around local Z.
 */
export function eulerYXZToMat3(yawDeg, pitchDeg, rollDeg) {
  const y = yawDeg * DEG2RAD;
  const x = pitchDeg * DEG2RAD;
  const z = rollDeg * DEG2RAD;
  const cy = Math.cos(y), sy = Math.sin(y);
  const cx = Math.cos(x), sx = Math.sin(x);
  const cz = Math.cos(z), sz = Math.sin(z);

  return [
    cy * cz + sy * sx * sz, cz * sy * sx - cy * sz, cx * sy,
    cx * sz,                cx * cz,                -sx,
    cy * sx * sz - cz * sy, cy * cz * sx + sy * sz, cy * cx,
  ];
}

/**
 * Convert camera-to-world rotation matrix R (row-major 3x3) to YXZ Euler angles (deg).
 */
export function mat3ToEulerYXZ(m) {
  const sx = -m[5];
  const pitch = Math.asin(Math.max(-1, Math.min(1, sx)));
  let yaw = 0;
  let roll = 0;
  if (Math.abs(sx) < 0.99999) {
    yaw = Math.atan2(m[2], m[8]);
    roll = Math.atan2(m[3], m[4]);
  } else {
    yaw = Math.atan2(-m[6], m[0]);
    roll = 0;
  }
  return {
    yaw: yaw * RAD2DEG,
    pitch: pitch * RAD2DEG,
    roll: roll * RAD2DEG,
  };
}

/**
 * Build camera-to-world rotation matrix so a camera at `pos` looks at `target`.
 */
export function lookAtMat3(pos, target, up = { x: 0, y: 1, z: 0 }) {
  const forward = norm3(sub3(target, pos)); // local -Z in world
  const zAxis = scale3(forward, -1);        // local +Z in world
  let xAxis = norm3(cross3(up, zAxis));
  if (len3(xAxis) < 1e-6) {
    xAxis = { x: 1, y: 0, z: 0 };
  }
  const yAxis = cross3(zAxis, xAxis);
  // Columns are local X, Y, Z expressed in world coordinates
  return [
    xAxis.x, yAxis.x, zAxis.x,
    xAxis.y, yAxis.y, zAxis.y,
    xAxis.z, yAxis.z, zAxis.z,
  ];
}

/**
 * Convert browser DeviceOrientationEvent (alpha, beta, gamma in deg)
 * into a camera-to-world orientation (yaw, pitch, roll in deg) for the rear camera.
 * Follows W3C DeviceOrientation spec with screen orientation compensation.
 */
export function deviceOrientationToEulerYXZ(alphaDeg = 0, betaDeg = 90, gammaDeg = 0, screenAngleDeg = 0) {
  const alpha = alphaDeg * DEG2RAD; // Z
  const beta = betaDeg * DEG2RAD;   // X'
  const gamma = gammaDeg * DEG2RAD; // Y''
  const orient = screenAngleDeg * DEG2RAD;

  // Build rotation from device frame to ENU earth frame using Z-X-Y intrinsic
  const ca = Math.cos(alpha), sa = Math.sin(alpha);
  const cb = Math.cos(beta), sb = Math.sin(beta);
  const cg = Math.cos(gamma), sg = Math.sin(gamma);

  // R_z(alpha) * R_x(beta) * R_y(gamma)
  const rZ = [ca, -sa, 0, sa, ca, 0, 0, 0, 1];
  const rX = [1, 0, 0, 0, cb, -sb, 0, sb, cb];
  const rY = [cg, 0, sg, 0, 1, 0, -sg, 0, cg];
  const rDevToEnu = mulMat3(mulMat3(rZ, rX), rY);

  // Screen rotation around device -Z
  const co = Math.cos(-orient), so = Math.sin(-orient);
  const rScreen = [co, -so, 0, so, co, 0, 0, 0, 1];

  // Rear camera looks along device -Z; align ENU (Z-up) to Three.js world (Y-up):
  // worldX = East (X), worldY = Up (Z), worldZ = -North (-Y)
  const enuToWorld = [
    1, 0,  0,
    0, 0,  1,
    0, -1, 0,
  ];

  // Base correction so upright portrait phone (beta=90, alpha=0, gamma=0) looks horizontally along -Z
  const rCamToWorld = mulMat3(enuToWorld, mulMat3(rDevToEnu, rScreen));
  return mat3ToEulerYXZ(rCamToWorld);
}

/**
 * Compute camera intrinsics from vertical FOV (degrees) and image dimensions.
 */
export function intrinsicsFromFov(width, height, vFovDeg = 55) {
  const fy = (height * 0.5) / Math.tan((vFovDeg * DEG2RAD) * 0.5);
  const fx = fy;
  return { fx, fy, cx: width * 0.5, cy: height * 0.5, width, height, vFovDeg };
}

/**
 * Normalize camera pose object so it always has:
 * position {x,y,z}, rotation {yaw,pitch,roll}, R (3x3 cam->world), intrinsics.
 */
export function buildCameraModel(cam, width, height) {
  const pos = cam.position || { x: 0, y: 1, z: 3 };
  const rot = cam.rotation || { yaw: 0, pitch: 0, roll: 0 };
  const R = cam.R && cam.R.length === 9 ? cam.R : eulerYXZToMat3(rot.yaw, rot.pitch, rot.roll);
  const K = intrinsicsFromFov(width, height, cam.fov || 55);
  return {
    id: cam.id,
    label: cam.label || cam.id,
    pos,
    rot,
    R,
    K,
  };
}

/**
 * Convert image pixel (u, v) to a unit ray direction in WORLD coordinates.
 */
export function pixelToWorldRay(camModel, u, v) {
  const { K, R } = camModel;
  const local = norm3({
    x: (u - K.cx) / K.fx,
    y: -(v - K.cy) / K.fy,
    z: -1,
  });
  return norm3(mulMat3Vec3(R, local));
}

/**
 * Project a 3D world point P onto a camera's pixel coordinates.
 * Returns { u, v, depth } or null if behind the camera.
 */
export function projectWorldPoint(camModel, P) {
  const rel = sub3(P, camModel.pos);
  const pCam = mulMat3TVec3(camModel.R, rel);
  const depth = -pCam.z; // Camera looks along -Z
  if (depth <= 1e-4) return null;
  const { K } = camModel;
  const u = K.cx + K.fx * (pCam.x / depth);
  const v = K.cy - K.fy * (pCam.y / depth);
  return { u, v, depth };
}

/**
 * Solve 3x3 linear system A * x = b via Gaussian elimination with partial pivoting.
 */
export function solve3x3(A, b) {
  const M = [
    [A[0], A[1], A[2], b[0]],
    [A[3], A[4], A[5], b[1]],
    [A[6], A[7], A[8], b[2]],
  ];

  for (let col = 0; col < 3; col++) {
    let pivot = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let row = col + 1; row < 3; row++) {
      const v = Math.abs(M[row][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = row;
      }
    }
    if (maxAbs < 1e-10) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let j = col; j < 4; j++) M[col][j] /= diag;
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      for (let j = col; j < 4; j++) {
        M[row][j] -= factor * M[col][j];
      }
    }
  }
  return { x: M[0][3], y: M[1][3], z: M[2][3] };
}

/**
 * Solve linear least-squares multi-view triangulation for N >= 2 rays!
 * Minimizes sum_i || (I - d_i d_i^T) (X - o_i) ||^2
 * Each observation is { origin: Vec3, dir: Vec3 (unit), camModel, u, v }.
 * Returns { point, reprojErrorPx, maxAngleDeg, depths } or null.
 */
export function triangulateMultiView(observations) {
  if (!observations || observations.length < 2) return null;

  const A = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const b = [0, 0, 0];

  for (const obs of observations) {
    const { origin: o, dir: d } = obs;
    // P = I - d d^T
    const p00 = 1 - d.x * d.x;
    const p01 = -d.x * d.y;
    const p02 = -d.x * d.z;
    const p11 = 1 - d.y * d.y;
    const p12 = -d.y * d.z;
    const p22 = 1 - d.z * d.z;

    A[0] += p00; A[1] += p01; A[2] += p02;
    A[3] += p01; A[4] += p11; A[5] += p12;
    A[6] += p02; A[7] += p12; A[8] += p22;

    b[0] += p00 * o.x + p01 * o.y + p02 * o.z;
    b[1] += p01 * o.x + p11 * o.y + p12 * o.z;
    b[2] += p02 * o.x + p12 * o.y + p22 * o.z;
  }

  const point = solve3x3(A, b);
  if (!point) return null;

  // Verify cheirality (point in front of every camera) & reprojection error
  let errSum = 0;
  const depths = [];
  for (const obs of observations) {
    const proj = projectWorldPoint(obs.camModel, point);
    if (!proj || proj.depth < 0.15 || proj.depth > 35) return null;
    const du = proj.u - obs.u;
    const dv = proj.v - obs.v;
    errSum += Math.hypot(du, dv);
    depths.push(proj.depth);
  }

  // Max parallax angle between any pair of rays
  let maxAngleCos = 1;
  for (let i = 0; i < observations.length; i++) {
    for (let j = i + 1; j < observations.length; j++) {
      const c = Math.max(-1, Math.min(1, dot3(observations[i].dir, observations[j].dir)));
      if (c < maxAngleCos) maxAngleCos = c;
    }
  }
  const maxAngleDeg = Math.acos(maxAngleCos) * RAD2DEG;

  return {
    point,
    reprojErrorPx: errSum / observations.length,
    maxAngleDeg,
    depths,
  };
}

/**
 * Compute epipolar line (a*u + b*v + c = 0) in camera B for a pixel (uA, vA) in camera A.
 * Uses the exact geometric back-projection of two points along ray A (near & far).
 */
export function computeEpipolarLine(camA, camB, uA, vA, minDepth = 0.4, maxDepth = 12.0) {
  const rayA = pixelToWorldRay(camA, uA, vA);
  const pNear = add3(camA.pos, scale3(rayA, minDepth));
  const pFar = add3(camA.pos, scale3(rayA, maxDepth));

  const qNear = projectWorldPoint(camB, pNear);
  const qFar = projectWorldPoint(camB, pFar);
  if (!qNear && !qFar) return null;

  // Handle ray segment crossing camB image plane cleanly
  let start = qNear;
  let end = qFar;
  if (!start || !end) {
    const steps = 6;
    const valid = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const d = minDepth + (maxDepth - minDepth) * t;
      const q = projectWorldPoint(camB, add3(camA.pos, scale3(rayA, d)));
      if (q) valid.push(q);
    }
    if (valid.length < 2) return null;
    start = valid[0];
    end = valid[valid.length - 1];
  }

  return { start, end, rayA };
}

/**
 * General Gaussian elimination solver for N x N linear system A * x = b.
 */
export function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Compute baseline stats across all active cameras.
 */
export function computeCameraNetworkStats(cameras) {
  const n = cameras.length;
  let minBaseline = Infinity;
  let maxBaseline = 0;
  let sumBaseline = 0;
  let pairCount = 0;
  const pairs = [];

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = dist3(cameras[i].position, cameras[j].position);
      pairs.push({ a: cameras[i], b: cameras[j], distance: d });
      if (d < minBaseline) minBaseline = d;
      if (d > maxBaseline) maxBaseline = d;
      sumBaseline += d;
      pairCount++;
    }
  }

  return {
    cameraCount: n,
    pairCount,
    minBaseline: pairCount ? minBaseline : 0,
    maxBaseline: pairCount ? maxBaseline : 0,
    avgBaseline: pairCount ? sumBaseline / pairCount : 0,
    pairs,
  };
}
