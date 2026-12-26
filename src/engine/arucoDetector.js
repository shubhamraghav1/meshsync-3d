/**
 * Zero-dependency ArUco-style 4x4 fiducial marker generator, detector,
 * and planar PnP (homography decomposition) 6-DoF pose estimator.
 *
 * Marker layout (6x6 cells including 1-cell solid black border, plus white quiet zone):
 *   Row 0: 0 0 0 0 0 0
 *   Row 1-4: 0 b b b b 0
 *   Row 5: 0 0 0 0 0 0
 * where 0 = black, 1 = white.
 *
 * When placed flat on the ground plane (Y=0) centered at the world origin (0,0,0),
 * the 4 outer black corners (clockwise from top-left when viewed from +Y) sit at:
 *   TL: (-s/2, 0, -s/2)
 *   TR: (+s/2, 0, -s/2)
 *   BR: (+s/2, 0, +s/2)
 *   BL: (-s/2, 0, +s/2)
 */
import { solveLinearSystem, cross3, norm3, dot3, mat3ToEulerYXZ, mulMat3, mulMat3TVec3 } from './math3d.js';

// Distinct 4x4 binary patterns with good rotation & Hamming separation (IDs 0..5)
export const MARKER_DICTIONARY = {
  0: [
    [1, 0, 1, 1],
    [0, 1, 0, 1],
    [1, 1, 0, 0],
    [0, 0, 1, 0],
  ],
  1: [
    [1, 1, 0, 1],
    [1, 0, 0, 0],
    [0, 1, 1, 0],
    [0, 0, 1, 1],
  ],
  2: [
    [0, 1, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 0],
    [1, 0, 0, 0],
  ],
  3: [
    [1, 0, 0, 1],
    [0, 1, 1, 0],
    [1, 0, 1, 0],
    [0, 0, 0, 1],
  ],
  4: [
    [0, 1, 0, 1],
    [1, 1, 1, 0],
    [0, 0, 1, 1],
    [1, 0, 0, 1],
  ],
  5: [
    [1, 1, 1, 0],
    [0, 0, 1, 0],
    [1, 0, 0, 1],
    [0, 1, 0, 0],
  ],
};

function rotatePattern90(grid) {
  const n = grid.length;
  const out = Array.from({ length: n }, () => new Array(n));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      out[c][n - 1 - r] = grid[r][c];
    }
  }
  return out;
}

const PRECOMPUTED_ROTATIONS = [];
for (const [idStr, base] of Object.entries(MARKER_DICTIONARY)) {
  const id = Number(idStr);
  let cur = base;
  for (let rot = 0; rot < 4; rot++) {
    PRECOMPUTED_ROTATIONS.push({
      id,
      rot, // number of 90-deg CW rotations needed to match canonical orientation
      bits: cur.flat(),
    });
    cur = rotatePattern90(cur);
  }
}

/**
 * Draw a crisp ArUco calibration marker onto a Canvas element (with white quiet zone).
 */
export function drawMarkerToCanvas(canvas, id = 0, sizePx = 512, quietZoneCells = 1) {
  const pattern = MARKER_DICTIONARY[id] || MARKER_DICTIONARY[0];
  const gridCells = 6;
  const totalCells = gridCells + quietZoneCells * 2;
  const cellPx = sizePx / totalCells;

  canvas.width = sizePx;
  canvas.height = sizePx;
  const ctx = canvas.getContext('2d');

  // Quiet zone (pure white)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sizePx, sizePx);

  // Outer black border + inner 4x4 bits
  for (let r = 0; r < gridCells; r++) {
    for (let c = 0; c < gridCells; c++) {
      const isBorder = r === 0 || r === gridCells - 1 || c === 0 || c === gridCells - 1;
      const bit = isBorder ? 0 : pattern[r - 1][c - 1];
      ctx.fillStyle = bit ? '#ffffff' : '#000000';
      ctx.fillRect(
        Math.floor((c + quietZoneCells) * cellPx),
        Math.floor((r + quietZoneCells) * cellPx),
        Math.ceil(cellPx),
        Math.ceil(cellPx)
      );
    }
  }
  return canvas;
}

/**
 * Compute homography H mapping unit square [(0,0),(1,0),(1,1),(0,1)] -> image quad corners.
 */
function computeHomography(dstPts) {
  const srcPts = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = srcPts[i];
    const [u, v] = [dstPts[i].x, dstPts[i].y];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinearSystem(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function projectHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  if (Math.abs(w) < 1e-8) return null;
  return {
    x: (H[0] * x + H[1] * y + H[2]) / w,
    y: (H[3] * x + H[4] * y + H[5]) / w,
  };
}

/**
 * Convert RGBA ImageData to grayscale Uint8Array.
 */
function toGrayscale(rgba, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return gray;
}

/**
 * Adaptive thresholding via integral image (fast O(W*H)).
 */
function adaptiveThreshold(gray, width, height, radius = 9, delta = 12) {
  const w1 = width + 1;
  const integral = new Uint32Array(w1 * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const rowOff = y * width;
    const intOff = (y + 1) * w1;
    const prevOff = y * w1;
    for (let x = 0; x < width; x++) {
      rowSum += gray[rowOff + x];
      integral[intOff + x + 1] = integral[prevOff + x + 1] + rowSum;
    }
  }

  const bin = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum =
        integral[(y1 + 1) * w1 + (x1 + 1)] -
        integral[y0 * w1 + (x1 + 1)] -
        integral[(y1 + 1) * w1 + x0] +
        integral[y0 * w1 + x0];
      const thresh = sum / count - delta;
      bin[rowOff + x] = gray[rowOff + x] < thresh ? 1 : 0; // 1 = dark (foreground)
    }
  }
  return bin;
}

/**
 * Order 4 quad corners clockwise: TL, TR, BR, BL.
 */
function orderQuadClockwise(pts) {
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
  const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // Ensure top-left (smallest x+y) is index 0
  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y;
    if (s < minSum) {
      minSum = s;
      tlIdx = i;
    }
  }
  return [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4],
  ];
}

function quadArea(q) {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    area += q[i].x * q[j].y - q[j].x * q[i].y;
  }
  return Math.abs(area) * 0.5;
}

function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const p0 = q[i];
    const p1 = q[(i + 1) % 4];
    const p2 = q[(i + 2) % 4];
    const c = (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
    if (Math.abs(c) < 1e-4) return false;
    const s = c > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Find candidate dark square quads using BFS connected components on the binary mask,
 * extracting extreme corner points along rotated diagonals & refining via edge lines.
 */
function findCandidateQuads(bin, width, height) {
  const visited = new Uint8Array(width * height);
  const minArea = Math.max(120, width * height * 0.0025);
  const maxArea = width * height * 0.55;
  const quads = [];
  const stack = [];

  for (let sy = 2; sy < height - 2; sy += 2) {
    for (let sx = 2; sx < width - 2; sx += 2) {
      const startIdx = sy * width + sx;
      if (!bin[startIdx] || visited[startIdx]) continue;

      let minX = width, maxX = 0, minY = height, maxY = 0;
      let count = 0;
      let borderPts = [];
      let touchEdge = false;

      stack.length = 0;
      stack.push(startIdx);
      visited[startIdx] = 1;

      while (stack.length > 0) {
        const idx = stack.pop();
        const y = (idx / width) | 0;
        const x = idx - y * width;
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchEdge = true;

        // Check 4-neighbors
        let isBorder = false;
        const nIdx = [idx - 1, idx + 1, idx - width, idx + width];
        for (let k = 0; k < 4; k++) {
          const ni = nIdx[k];
          if (ni < 0 || ni >= width * height) {
            isBorder = true;
            continue;
          }
          if (!bin[ni]) {
            isBorder = true;
          } else if (!visited[ni]) {
            visited[ni] = 1;
            stack.push(ni);
          }
        }
        if (isBorder && (borderPts.length < 400 || (count & 3) === 0)) {
          borderPts.push({ x, y });
        }
      }

      if (touchEdge || count < minArea * 0.3 || borderPts.length < 24) continue;
      const bw = maxX - minX;
      const bh = maxY - minY;
      if (bw < 14 || bh < 14) continue;
      const bboxArea = bw * bh;
      if (bboxArea < minArea || bboxArea > maxArea) continue;

      // Fast corner extraction: centroid + farthest point + perpendicular extremes + opposite
      let cx = 0, cy = 0;
      for (const p of borderPts) {
        cx += p.x;
        cy += p.y;
      }
      cx /= borderPts.length;
      cy /= borderPts.length;

      // 1) Farthest from centroid
      let c0 = borderPts[0];
      let maxD = -1;
      for (const p of borderPts) {
        const d = (p.x - cx) ** 2 + (p.y - cy) ** 2;
        if (d > maxD) {
          maxD = d;
          c0 = p;
        }
      }

      // 2) Farthest from c0
      let c2 = borderPts[0];
      maxD = -1;
      for (const p of borderPts) {
        const d = (p.x - c0.x) ** 2 + (p.y - c0.y) ** 2;
        if (d > maxD) {
          maxD = d;
          c2 = p;
        }
      }

      // 3) Extremes perpendicular to line (c0 -> c2)
      const dx = c2.x - c0.x;
      const dy = c2.y - c0.y;
      let c1 = borderPts[0];
      let c3 = borderPts[0];
      let maxPerp = -Infinity;
      let minPerp = Infinity;
      for (const p of borderPts) {
        const perp = (p.x - c0.x) * (-dy) + (p.y - c0.y) * dx;
        if (perp > maxPerp) {
          maxPerp = perp;
          c1 = p;
        }
        if (perp < minPerp) {
          minPerp = perp;
          c3 = p;
        }
      }

      const ordered = orderQuadClockwise([c0, c1, c2, c3]);
      if (!isConvexQuad(ordered)) continue;
      const area = quadArea(ordered);
      if (area < minArea || area > maxArea) continue;

      // Sanity check side lengths (avoid thin strips)
      const lens = [0, 1, 2, 3].map((i) => {
        const j = (i + 1) % 4;
        return Math.hypot(ordered[j].x - ordered[i].x, ordered[j].y - ordered[i].y);
      });
      const minSide = Math.min(...lens);
      const maxSide = Math.max(...lens);
      if (minSide < 12 || maxSide / minSide > 4.2) continue;

      quads.push(ordered);
    }
  }

  return quads;
}

/**
 * Sample bilinear grayscale intensity.
 */
function sampleGray(gray, width, height, x, y) {
  const xi = Math.max(0, Math.min(width - 2, x | 0));
  const yi = Math.max(0, Math.min(height - 2, y | 0));
  const fx = Math.max(0, Math.min(1, x - xi));
  const fy = Math.max(0, Math.min(1, y - yi));
  const i00 = gray[yi * width + xi];
  const i10 = gray[yi * width + xi + 1];
  const i01 = gray[(yi + 1) * width + xi];
  const i11 = gray[(yi + 1) * width + xi + 1];
  return (
    i00 * (1 - fx) * (1 - fy) +
    i10 * fx * (1 - fy) +
    i01 * (1 - fx) * fy +
    i11 * fx * fy
  );
}

/**
 * Validate and decode a 6x6 ArUco marker inside a quad.
 */
function decodeQuad(gray, width, height, quad) {
  const H = computeHomography(quad);
  if (!H) return null;

  // Sample average intensity inside each of the 6x6 cells (avoid edges)
  const cells = new Float32Array(36);
  let borderSum = 0;
  let borderCount = 0;
  let minVal = 255;
  let maxVal = 0;

  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      let acc = 0;
      const offs = [0.35, 0.5, 0.65];
      for (const oy of offs) {
        for (const ox of offs) {
          const p = projectHomography(H, (c + ox) / 6, (r + oy) / 6);
          if (!p || p.x < 0 || p.y < 0 || p.x >= width - 1 || p.y >= height - 1) return null;
          acc += sampleGray(gray, width, height, p.x, p.y);
        }
      }
      const val = acc / 9;
      cells[r * 6 + c] = val;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
      if (r === 0 || r === 5 || c === 0 || c === 5) {
        borderSum += val;
        borderCount++;
      }
    }
  }

  // Require sufficient contrast inside marker
  if (maxVal - minVal < 40) return null;

  const threshold = (minVal + maxVal) * 0.5;
  // Verify solid black border (allow at most 1 noisy border cell)
  let badBorder = 0;
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      if (r === 0 || r === 5 || c === 0 || c === 5) {
        if (cells[r * 6 + c] > threshold * 1.12) badBorder++;
      }
    }
  }
  if (badBorder > 1) return null;
  if (borderSum / borderCount > threshold) return null;

  // Extract 4x4 inner bits
  const bits = [];
  for (let r = 1; r <= 4; r++) {
    for (let c = 1; c <= 4; c++) {
      bits.push(cells[r * 6 + c] >= threshold ? 1 : 0);
    }
  }

  // Match against dictionary across all 4 rotations with Hamming tolerance <= 1
  let best = null;
  let bestDist = 99;
  for (const cand of PRECOMPUTED_ROTATIONS) {
    let dist = 0;
    for (let i = 0; i < 16; i++) {
      if (bits[i] !== cand.bits[i]) dist++;
    }
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  if (!best || bestDist > 1) return null;

  // Rotate corners so index 0 corresponds to canonical top-left (-s/2, 0, -s/2)
  const shift = (4 - best.rot) % 4;
  const orientedCorners = [
    quad[shift % 4],
    quad[(shift + 1) % 4],
    quad[(shift + 2) % 4],
    quad[(shift + 3) % 4],
  ];

  return {
    id: best.id,
    hammingDist: bestDist,
    confidence: 1 - bestDist * 0.25,
    corners: orientedCorners,
    contrast: maxVal - minVal,
  };
}

/**
 * Estimate 3D camera pose (world position & orientation) from 4 canonical marker corners
 * lying flat on Y=0 plane centered at (0,0,0), via planar homography decomposition.
 *
 * Uses exact Three.js camera intrinsics convention (local -Z forward, +Y up, +X right).
 */
export function estimatePoseFromMarkerCorners(corners, width, height, fovDeg = 55, markerSizeMeters = 0.22) {
  const half = markerSizeMeters * 0.5;
  const fy = (height * 0.5) / Math.tan((fovDeg * Math.PI) / 360);
  const fx = fy;
  const cx = width * 0.5;
  const cy = height * 0.5;

  // Canonical marker plane coords (u_m = X_world, v_m = Z_world)
  const objPts = [
    [-half, -half], // TL
    [half, -half],  // TR
    [half, half],   // BR
    [-half, half],  // BL
  ];

  // Normalized camera-plane coordinates (x_c/(-z_c), y_c/(-z_c))
  // Matches pixelToWorldRay: x = (u-cx)/fx, y = -(v-cy)/fy, z = -1
  const imgPts = corners.map((c) => [
    (c.x - cx) / fx,
    -(c.y - cy) / fy,
  ]);

  // Solve homography H mapping (X_world, Z_world, 1) -> (x_n, y_n, 1)
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [X, Z] = objPts[i];
    const [xn, yn] = imgPts[i];
    A.push([X, Z, 1, 0, 0, 0, -xn * X, -xn * Z]);
    b.push(xn);
    A.push([0, 0, 0, X, Z, 1, -yn * X, -yn * Z]);
    b.push(yn);
  }
  const h = solveLinearSystem(A, b);
  if (!h) return null;

  // Note: because camera ray is [x_n, y_n, -1], the world->cam projection satisfies:
  //   d * [x_n, y_n, -1]^T = R_wc * [X, 0, Z]^T + t_wc
  // Wait: flip third row sign so h maps to positive scale lambda * [x_n, y_n, 1]
  // Equivalent to working with negated z_cam (d = -z_cam > 0):
  let h1 = { x: h[0], y: h[3], z: -h[6] }; // column for X_world
  let h2 = { x: h[1], y: h[4], z: -h[7] }; // column for Z_world
  let tVec = { x: h[2], y: h[5], z: -1 };

  // Ensure marker is in front of camera (t_wc.z < 0 in Three.js camera frame)
  const n1 = Math.hypot(h1.x, h1.y, h1.z);
  const n2 = Math.hypot(h2.x, h2.y, h2.z);
  if (n1 < 1e-6 || n2 < 1e-6) return null;
  let scale = 2 / (n1 + n2);

  // If tVec.z > 0, flip sign of homography so marker lies at -Z (in front of camera)
  if (tVec.z * scale > 0) {
    scale = -scale;
  }

  let rX = { x: h1.x * scale, y: h1.y * scale, z: h1.z * scale };
  let rZ = { x: h2.x * scale, y: h2.y * scale, z: h2.z * scale };
  const t = { x: tVec.x * scale, y: tVec.y * scale, z: tVec.z * scale };

  // Orthonormalize right-handed basis (rX, rY, rZ) where rY = cross(rZ, rX)
  rX = norm3(rX);
  let rY = norm3(cross3(rZ, rX));
  rZ = norm3(cross3(rX, rY));

  // Ensure det(R_wc) = +1
  if (dot3(cross3(rX, rY), rZ) < 0) {
    rY = { x: -rY.x, y: -rY.y, z: -rY.z };
  }

  // R_wc (world -> cam) columns are rX, rY, rZ
  const R_wc = [
    rX.x, rY.x, rZ.x,
    rX.y, rY.y, rZ.y,
    rX.z, rY.z, rZ.z,
  ];

  // Camera -> World rotation is R_cw = R_wc^T
  const R_cw = [
    R_wc[0], R_wc[3], R_wc[6],
    R_wc[1], R_wc[4], R_wc[7],
    R_wc[2], R_wc[5], R_wc[8],
  ];

  // Camera world position: C = -R_cw * t
  const negT = { x: -t.x, y: -t.y, z: -t.z };
  const position = mulMat3TVec3(R_wc, negT);

  const rotation = mat3ToEulerYXZ(R_cw);
  const distance = Math.hypot(position.x, position.y, position.z);

  if (!Number.isFinite(distance) || distance < 0.08 || distance > 20) {
    return null;
  }

  return {
    position,
    rotation,
    R: R_cw,
    distance,
  };
}

/**
 * Detect ArUco calibration markers in an ImageData frame and estimate camera poses.
 */
export function detectMarkers(imageData, options = {}) {
  const {
    fovDeg = 55,
    markerSizeMeters = 0.22,
    allowedIds = null,
  } = options;
  const { data, width, height } = imageData;
  const gray = toGrayscale(data, width, height);
  const radius = Math.max(7, Math.floor(Math.min(width, height) * 0.035));
  const bin = adaptiveThreshold(gray, width, height, radius, 10);
  const quads = findCandidateQuads(bin, width, height);

  const results = [];
  const seenIds = new Set();

  for (const quad of quads) {
    const decoded = decodeQuad(gray, width, height, quad);
    if (!decoded) continue;
    if (allowedIds && !allowedIds.includes(decoded.id)) continue;
    if (seenIds.has(decoded.id)) continue;
    seenIds.add(decoded.id);

    const pose = estimatePoseFromMarkerCorners(
      decoded.corners,
      width,
      height,
      fovDeg,
      markerSizeMeters
    );

    results.push({
      ...decoded,
      pose,
    });
  }

  return results;
}
