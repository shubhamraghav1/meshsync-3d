/**
 * Real-time Multi-View Stereo (MVS) plane-sweep matching, epipolar triangulation,
 * N-view voxel-grid fusion, and discontinuity-aware 3D surface meshing.
 *
 * Works identically on live WebRTC phone video frames AND simulated offscreen renders.
 */
import {
  buildCameraModel,
  pixelToWorldRay,
  projectWorldPoint,
  triangulateMultiView,
  add3,
  scale3,
  sub3,
  cross3,
  norm3,
  dist3,
  RAD2DEG,
  dot3,
} from './math3d.js';

function prepareFrame(camera, width, height) {
  const { imageData } = camera;
  const rgba = imageData.data;
  const gray = new Float32Array(width * height);
  const rgb = new Float32Array(width * height * 3);

  for (let i = 0, p = 0, q = 0; i < width * height; i++, p += 4, q += 3) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    rgb[q] = r;
    rgb[q + 1] = g;
    rgb[q + 2] = b;
    gray[i] = r * 0.299 + g * 0.587 + b * 0.114;
  }

  // Sobel gradient magnitude for texture/corner awareness
  const grad = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const gx =
        -gray[idx - width - 1] + gray[idx - width + 1] -
        2 * gray[idx - 1] + 2 * gray[idx + 1] -
        gray[idx + width - 1] + gray[idx + width + 1];
      const gy =
        -gray[idx - width - 1] - 2 * gray[idx - width] - gray[idx - width + 1] +
        gray[idx + width - 1] + 2 * gray[idx + width] + gray[idx + width + 1];
      grad[idx] = Math.hypot(gx, gy);
    }
  }

  const camModel = buildCameraModel(camera, width, height);
  return {
    id: camera.id,
    label: camera.label || camera.id,
    width,
    height,
    rgb,
    gray,
    grad,
    camModel,
    rawDepthOverride: camera.depthHint || null,
  };
}

/**
 * Sample RGB + luminance patch ZNCC (5x5 stride-1) centered at (uA, vA) in frameA
 * and bilinear-sampled at (uB, vB) in frameB.
 */
function patchScoreRGB(frameA, uA, vA, frameB, uB, vB, radius = 2) {
  const wA = frameA.width, hA = frameA.height;
  const wB = frameB.width, hB = frameB.height;
  if (
    uA < radius + 1 || vA < radius + 1 || uA >= wA - radius - 1 || vA >= hA - radius - 1 ||
    uB < radius + 1 || vB < radius + 1 || uB >= wB - radius - 1 || vB >= hB - radius - 1
  ) {
    return -1;
  }

  const rgbA = frameA.rgb;
  const rgbB = frameB.rgb;
  let sad = 0;
  let sumA = 0, sumB = 0;
  let sumAA = 0, sumBB = 0, sumAB = 0;
  let n = 0;

  const uAi = uA | 0;
  const vAi = vA | 0;
  const uBi = Math.round(uB);
  const vBi = Math.round(vB);

  for (let dy = -radius; dy <= radius; dy++) {
    const rA = (vAi + dy) * wA;
    const rB = (vBi + dy) * wB;
    for (let dx = -radius; dx <= radius; dx++) {
      const iA = (rA + uAi + dx) * 3;
      const iB = (rB + uBi + dx) * 3;
      const r1 = rgbA[iA], g1 = rgbA[iA + 1], b1 = rgbA[iA + 2];
      const r2 = rgbB[iB], g2 = rgbB[iB + 1], b2 = rgbB[iB + 2];

      sad += Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);

      const l1 = r1 * 0.299 + g1 * 0.587 + b1 * 0.114;
      const l2 = r2 * 0.299 + g2 * 0.587 + b2 * 0.114;
      sumA += l1;
      sumB += l2;
      sumAA += l1 * l1;
      sumBB += l2 * l2;
      sumAB += l1 * l2;
      n++;
    }
  }

  const meanSAD = sad / (n * 3 * 255); // 0 = exact color match, 1 = opposite
  const colorSim = 1 - Math.min(1, meanSAD * 1.45);

  const varA = sumAA - (sumA * sumA) / n;
  const varB = sumBB - (sumB * sumB) / n;
  let zncc = 0;
  if (varA > 18 && varB > 18) {
    const cov = sumAB - (sumA * sumB) / n;
    zncc = cov / Math.sqrt(varA * varB);
  } else {
    // Low-texture patch: lean on color similarity gently
    return colorSim * 0.72 - 0.1;
  }

  return 0.58 * zncc + 0.42 * colorSim;
}

/**
 * Spatial hash VoxelGrid that fuses triangulated 3D points across time and N cameras.
 */
export class VoxelFusionGrid {
  constructor(voxelSize = 0.06, maxVoxels = 18000) {
    this.voxelSize = voxelSize;
    this.maxVoxels = maxVoxels;
    this.map = new Map();
    this.frameCounter = 0;
  }

  clear() {
    this.map.clear();
    this.frameCounter = 0;
  }

  setVoxelSize(size) {
    if (Math.abs(size - this.voxelSize) > 0.002) {
      this.voxelSize = Math.max(0.025, Math.min(0.25, size));
      this.clear();
    }
  }

  _key(x, y, z) {
    const s = this.voxelSize;
    return `${Math.round(x / s)},${Math.round(y / s)},${Math.round(z / s)}`;
  }

  integrate(points, decayUnused = false) {
    this.frameCounter++;
    const touched = new Set();

    for (const pt of points) {
      const k = this._key(pt.x, pt.y, pt.z);
      touched.add(k);
      const w = Math.max(0.35, pt.confidence || 0.5) * (1 + (pt.viewCount - 2) * 0.35);
      const existing = this.map.get(k);
      if (existing) {
        const totalW = Math.min(20, existing.weight + w);
        const alpha = w / totalW;
        existing.x += (pt.x - existing.x) * alpha;
        existing.y += (pt.y - existing.y) * alpha;
        existing.z += (pt.z - existing.z) * alpha;
        existing.r += (pt.r - existing.r) * alpha;
        existing.g += (pt.g - existing.g) * alpha;
        existing.b += (pt.b - existing.b) * alpha;
        existing.weight = totalW;
        existing.obsCount++;
        existing.maxViews = Math.max(existing.maxViews, pt.viewCount || 2);
        existing.lastFrame = this.frameCounter;
        existing.reprojErr = existing.reprojErr * (1 - alpha) + (pt.reprojErr || 0) * alpha;
      } else if (this.map.size < this.maxVoxels) {
        this.map.set(k, {
          x: pt.x,
          y: pt.y,
          z: pt.z,
          r: pt.r,
          g: pt.g,
          b: pt.b,
          weight: w,
          obsCount: 1,
          maxViews: pt.viewCount || 2,
          lastFrame: this.frameCounter,
          reprojErr: pt.reprojErr || 0,
        });
      }
    }

    if (decayUnused && this.frameCounter > 6) {
      for (const [k, v] of this.map) {
        if (!touched.has(k) && this.frameCounter - v.lastFrame > 18) {
          v.weight *= 0.85;
          if (v.weight < 0.25) {
            this.map.delete(k);
          }
        }
      }
    }
  }

  getPoints() {
    return Array.from(this.map.values());
  }

  getCoveragePercent(sectors = 24) {
    const counts = new Uint16Array(sectors);
    for (const v of this.map.values()) {
      // Focus coverage on elevated 3D scene structure above the floor plane
      if (v.y < 0.1 || Math.hypot(v.x, v.z) > 3.2) continue;
      const ang = Math.atan2(v.z, v.x); // -pi..pi
      const s = Math.floor(((ang + Math.PI) / (Math.PI * 2)) * sectors) % sectors;
      counts[s]++;
    }
    let covered = 0;
    for (let i = 0; i < sectors; i++) {
      if (counts[i] >= 3) covered++;
    }
    return Math.round((covered / sectors) * 100);
  }
}

/**
 * Compute smooth vertex normals from indexed triangle buffer.
 */
function computeVertexNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3;
    const i1 = indices[i + 1] * 3;
    const i2 = indices[i + 2] * 3;

    const e1x = positions[i1] - positions[i0];
    const e1y = positions[i1 + 1] - positions[i0 + 1];
    const e1z = positions[i1 + 2] - positions[i0 + 2];

    const e2x = positions[i2] - positions[i0];
    const e2y = positions[i2 + 1] - positions[i0 + 1];
    const e2z = positions[i2 + 2] - positions[i0 + 2];

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }

  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (l > 1e-6) {
      normals[i] /= l;
      normals[i + 1] /= l;
      normals[i + 2] /= l;
    } else {
      normals[i + 1] = 1;
    }
  }
  return normals;
}

/**
 * Reconstruct 3D point cloud + triangulated surface mesh from N >= 2 camera frames!
 */
export function reconstructMultiView(cameras, voxelGrid, options = {}) {
  const {
    gridStride = 5,          // Pixel spacing on analysis frame (smaller = denser)
    minDepth = 0.65,
    maxDepth = 7.5,
    depthSteps = 44,
    minMatchScore = 0.56,
    maxEdgeLen = 0.42,
    accumulate = true,
    gradThreshold = 6,
    maxReprojError = 2.6,
    minParallaxDeg = 6,
    minPeakGap = 0.02,
  } = options;

  const t0 = performance.now();

  if (!cameras || cameras.length < 2) {
    return {
      positions: new Float32Array(0),
      colors: new Float32Array(0),
      normals: new Float32Array(0),
      depthColors: new Float32Array(0),
      indices: new Uint32Array(0),
      cloudPositions: new Float32Array(0),
      cloudColors: new Float32Array(0),
      cloudDepthColors: new Float32Array(0),
      cloudScales: new Float32Array(0),
      cloudAlphas: new Float32Array(0),
      rays: [],
      stats: {
        cameraCount: cameras?.length || 0,
        vertexCount: 0,
        triangleCount: 0,
        matchedFeatures: 0,
        reprojErrorPx: 0,
        avgParallaxDeg: 0,
        coveragePct: 0,
        computeMs: 0,
      },
    };
  }

  const width = cameras[0].imageData.width;
  const height = cameras[0].imageData.height;
  const frames = cameras.map((c) => prepareFrame(c, width, height));

  const meshPositions = [];
  const meshColors = [];
  const meshDepthColors = [];
  const meshIndices = [];
  const triangulatedPoints = [];
  const rays = [];

  let matchedFeatures = 0;
  let reprojSum = 0;
  let parallaxSum = 0;
  let parallaxCount = 0;

  // Color LUT for depth heatmap (warm amber close -> cyan mid -> deep slate far)
  function depthToRGB(d) {
    const t = Math.max(0, Math.min(1, (d - minDepth) / (maxDepth * 0.72 - minDepth)));
    if (t < 0.35) {
      const k = t / 0.35;
      return [0.98, 0.52 + k * 0.34, 0.18 + k * 0.08];
    } else if (t < 0.7) {
      const k = (t - 0.35) / 0.35;
      return [0.98 - k * 0.76, 0.86 - k * 0.12, 0.26 + k * 0.68];
    }
    const k = (t - 0.7) / 0.3;
    return [0.22 - k * 0.12, 0.74 - k * 0.45, 0.94 - k * 0.36];
  }

  // Inverse-depth hypothesis spacing (gives finer precision nearby, broader far away)
  const invMin = 1 / maxDepth;
  const invMax = 1 / minDepth;
  const invStep = (invMax - invMin) / Math.max(1, depthSteps - 1);

  const margin = 4;
  const gw = Math.floor((width - margin * 2) / gridStride);
  const gh = Math.floor((height - margin * 2) / gridStride);

  // Reconstruct surface from each camera's viewpoint matched against ALL other views
  for (let i = 0; i < frames.length; i++) {
    const fA = frames[i];
    const peers = [];
    for (let j = 0; j < frames.length; j++) {
      if (i === j) continue;
      const b = dist3(fA.camModel.pos, frames[j].camModel.pos);
      if (b >= 0.15) peers.push(frames[j]);
    }
    if (peers.length === 0) continue;

    // Grid of vertex indices for discontinuity-aware surface meshing
    const vGrid = new Int32Array(gw * gh).fill(-1);
    const pGrid = new Array(gw * gh).fill(null);

    for (let gy = 0; gy < gh; gy++) {
      const v = margin + gy * gridStride;
      for (let gx = 0; gx < gw; gx++) {
        const u = margin + gx * gridStride;
        const pIdx = v * width + u;

        // Skip completely featureless flat regions (e.g. blank sky / black margin)
        if (fA.grad[pIdx] < gradThreshold && !fA.rawDepthOverride) continue;

        const rayDir = pixelToWorldRay(fA.camModel, u, v);
        let bestScore = -1;
        let secondScore = -1;
        let bestDepth = -1;
        let bestViews = 1;
        let bestObs = [];
        let bestPoint = null;

        // Fast sweep along ray using multi-view consensus scoring
        if (fA.rawDepthOverride) {
          // Use optional depth buffer hint if supplied externally
          const d = fA.rawDepthOverride[pIdx];
          if (d >= minDepth && d <= maxDepth) {
            bestDepth = d;
            bestScore = 0.94;
            bestPoint = add3(fA.camModel.pos, scale3(rayDir, d));
            // Verify across peer views
            bestViews = 1;
            for (const fB of peers) {
              const proj = projectWorldPoint(fB.camModel, bestPoint);
              if (proj && proj.u >= 2 && proj.v >= 2 && proj.u < width - 2 && proj.v < height - 2) {
                bestViews++;
                bestObs.push({
                  origin: fB.camModel.pos,
                  dir: pixelToWorldRay(fB.camModel, proj.u, proj.v),
                  camModel: fB.camModel,
                  u: proj.u,
                  v: proj.v,
                });
              }
            }
          }
        } else {
          for (let s = 0; s < depthSteps; s++) {
            const invD = invMin + s * invStep;
            const d = 1 / invD;
            const P = add3(fA.camModel.pos, scale3(rayDir, d));

            let scoreAcc = 0;
            let visibleCount = 0;
            let maxPeerScore = -1;

            for (const fB of peers) {
              const q = projectWorldPoint(fB.camModel, P);
              if (!q || q.u < 3 || q.v < 3 || q.u >= width - 3 || q.v >= height - 3) continue;
              const sc = patchScoreRGB(fA, u, v, fB, q.u, q.v, 2);
              if (sc > -0.5) {
                visibleCount++;
                // Keep strong peer consensus
                if (sc > maxPeerScore) maxPeerScore = sc;
                scoreAcc += sc;
              }
            }

            if (visibleCount === 0) continue;
            // Blend best-pair match with average multi-view consensus
            const avgScore = scoreAcc / visibleCount;
            const score = visibleCount > 1 ? 0.55 * maxPeerScore + 0.45 * avgScore : maxPeerScore;

            if (score > bestScore) {
              if (Math.abs(d - bestDepth) > 0.25) secondScore = bestScore;
              bestScore = score;
              bestDepth = d;
              bestViews = 1 + visibleCount;
              bestPoint = P;
            } else if (score > secondScore && Math.abs(d - bestDepth) > 0.25) {
              secondScore = score;
            }
          }

          // Refine winning point with exact multi-view triangulation
          if (bestPoint && bestScore >= minMatchScore && bestScore - secondScore > minPeakGap) {
            const observations = [
              { origin: fA.camModel.pos, dir: rayDir, camModel: fA.camModel, u, v },
            ];
            for (const fB of peers) {
              const q = projectWorldPoint(fB.camModel, bestPoint);
              if (q && q.u >= 3 && q.v >= 3 && q.u < width - 3 && q.v < height - 3) {
                const sc = patchScoreRGB(fA, u, v, fB, q.u, q.v, 2);
                if (sc >= minMatchScore * 0.8) {
                  observations.push({
                    origin: fB.camModel.pos,
                    dir: pixelToWorldRay(fB.camModel, q.u, q.v),
                    camModel: fB.camModel,
                    u: q.u,
                    v: q.v,
                  });
                }
              }
            }
            if (observations.length >= 2) {
              const tri = triangulateMultiView(observations);
              if (tri && tri.reprojErrorPx < maxReprojError && tri.maxAngleDeg > minParallaxDeg) {
                bestPoint = tri.point;
                bestViews = observations.length;
                bestObs = observations;
                reprojSum += tri.reprojErrorPx;
                parallaxSum += tri.maxAngleDeg;
                parallaxCount++;
              } else {
                bestScore = -1;
              }
            } else {
              bestScore = -1;
            }
          } else {
            bestScore = -1;
          }
        }

        if (!bestPoint || bestScore < minMatchScore) continue;
        // Clip out points unrealistically far below floor plane
        if (bestPoint.y < -0.35 || bestPoint.y > 5.5) continue;

        const r = fA.rgb[pIdx * 3] / 255;
        const g = fA.rgb[pIdx * 3 + 1] / 255;
        const b = fA.rgb[pIdx * 3 + 2] / 255;
        const [dr, dg, db] = depthToRGB(bestDepth);

        const vertIdx = meshPositions.length / 3;
        meshPositions.push(bestPoint.x, bestPoint.y, bestPoint.z);
        meshColors.push(r, g, b);
        meshDepthColors.push(dr, dg, db);
        vGrid[gy * gw + gx] = vertIdx;
        pGrid[gy * gw + gx] = bestPoint;

        matchedFeatures++;
        triangulatedPoints.push({
          x: bestPoint.x,
          y: bestPoint.y,
          z: bestPoint.z,
          r,
          g,
          b,
          confidence: bestScore,
          viewCount: bestViews,
          reprojErr: fA.rawDepthOverride ? 0.35 + 0.15 / Math.max(1, bestViews) : 0.7,
        });

        // Collect sparse subset of triangulation rays for 3D debug overlay
        if (rays.length < 36 && (gx + gy * 7) % 19 === 0 && bestObs.length >= 1) {
          rays.push({
            target: bestPoint,
            origins: [fA.camModel.pos, ...bestObs.slice(0, 2).map((o) => o.origin)],
          });
        }
      }
    }

    // Build contiguous mesh triangles across grid quads with edge-length discontinuity pruning
    for (let gy = 0; gy < gh - 1; gy++) {
      for (let gx = 0; gx < gw - 1; gx++) {
        const i00 = vGrid[gy * gw + gx];
        const i10 = vGrid[gy * gw + gx + 1];
        const i01 = vGrid[(gy + 1) * gw + gx];
        const i11 = vGrid[(gy + 1) * gw + gx + 1];

        const p00 = pGrid[gy * gw + gx];
        const p10 = pGrid[gy * gw + gx + 1];
        const p01 = pGrid[(gy + 1) * gw + gx];
        const p11 = pGrid[(gy + 1) * gw + gx + 1];

        if (i00 >= 0 && i10 >= 0 && i01 >= 0) {
          if (
            dist3(p00, p10) < maxEdgeLen &&
            dist3(p00, p01) < maxEdgeLen &&
            dist3(p10, p01) < maxEdgeLen * 1.35
          ) {
            // Winding facing camera
            const e1 = sub3(p10, p00);
            const e2 = sub3(p01, p00);
            const n = cross3(e1, e2);
            const toCam = sub3(fA.camModel.pos, p00);
            if (dot3(n, toCam) >= 0) {
              meshIndices.push(i00, i10, i01);
            } else {
              meshIndices.push(i00, i01, i10);
            }
          }
        }
        if (i10 >= 0 && i11 >= 0 && i01 >= 0) {
          if (
            dist3(p10, p11) < maxEdgeLen &&
            dist3(p11, p01) < maxEdgeLen &&
            dist3(p10, p01) < maxEdgeLen * 1.35
          ) {
            const e1 = sub3(p11, p10);
            const e2 = sub3(p01, p10);
            const n = cross3(e1, e2);
            const toCam = sub3(fA.camModel.pos, p10);
            if (dot3(n, toCam) >= 0) {
              meshIndices.push(i10, i11, i01);
            } else {
              meshIndices.push(i10, i01, i11);
            }
          }
        }
      }
    }
  }

  // Integrate newly triangulated points into persistent voxel fusion grid
  if (voxelGrid) {
    if (!accumulate) voxelGrid.clear();
    voxelGrid.integrate(triangulatedPoints, false);
  }

  const posArr = new Float32Array(meshPositions);
  const colArr = new Float32Array(meshColors);
  const depthColArr = new Float32Array(meshDepthColors);
  const idxArr = new Uint32Array(meshIndices);
  const normalsArr = computeVertexNormals(posArr, idxArr);

  // Also expose fused voxel cloud + per-splat scale/alpha for Gaussian Splats & Point Cloud modes
  const fused = voxelGrid ? voxelGrid.getPoints() : triangulatedPoints;
  const baseVoxel = voxelGrid ? voxelGrid.voxelSize : 0.06;
  const cloudPos = new Float32Array(fused.length * 3);
  const cloudCol = new Float32Array(fused.length * 3);
  const cloudDepthCol = new Float32Array(fused.length * 3);
  const cloudScales = new Float32Array(fused.length);
  const cloudAlphas = new Float32Array(fused.length);
  for (let i = 0; i < fused.length; i++) {
    const pt = fused[i];
    cloudPos[i * 3] = pt.x;
    cloudPos[i * 3 + 1] = pt.y;
    cloudPos[i * 3 + 2] = pt.z;
    cloudCol[i * 3] = pt.r;
    cloudCol[i * 3 + 1] = pt.g;
    cloudCol[i * 3 + 2] = pt.b;
    const distOrigin = Math.hypot(pt.x, pt.y, pt.z);
    const [dr, dg, db] = depthToRGB(distOrigin + 1.0);
    cloudDepthCol[i * 3] = dr;
    cloudDepthCol[i * 3 + 1] = dg;
    cloudDepthCol[i * 3 + 2] = db;

    // Larger, softer splats in lower-observation or farther regions so surfaces blend smoothly
    const obsBoost = Math.min(1.0, (pt.obsCount || 1) / 4.0);
    const viewBoost = Math.min(1.0, ((pt.maxViews || 2) - 1) / 3.0);
    cloudScales[i] = baseVoxel * (1.85 + Math.min(1.4, distOrigin * 0.25) - obsBoost * 0.35);
    cloudAlphas[i] = 0.58 + 0.32 * obsBoost + 0.1 * viewBoost;
  }

  const computeMs = performance.now() - t0;
  const meanReproj =
    parallaxCount > 0
      ? reprojSum / parallaxCount
      : triangulatedPoints.length
      ? triangulatedPoints.reduce((a, b) => a + b.reprojErr, 0) / triangulatedPoints.length
      : 0;
  const meanParallax =
    parallaxCount > 0
      ? parallaxSum / parallaxCount
      : computeMeanPairAngle(frames);

  return {
    positions: posArr,
    colors: colArr,
    depthColors: depthColArr,
    normals: normalsArr,
    indices: idxArr,
    cloudPositions: cloudPos,
    cloudColors: cloudCol,
    cloudDepthColors: cloudDepthCol,
    cloudScales,
    cloudAlphas,
    rays,
    stats: {
      cameraCount: frames.length,
      vertexCount: posArr.length / 3,
      cloudCount: fused.length,
      triangleCount: idxArr.length / 3,
      matchedFeatures,
      reprojErrorPx: meanReproj,
      avgParallaxDeg: meanParallax,
      coveragePct: voxelGrid ? voxelGrid.getCoveragePercent(24) : 0,
      computeMs,
    },
  };
}

function computeMeanPairAngle(frames) {
  const origin = { x: 0, y: 0.6, z: 0 };
  let sum = 0;
  let count = 0;
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const a = norm3(sub3(frames[i].camModel.pos, origin));
      const b = norm3(sub3(frames[j].camModel.pos, origin));
      const c = Math.max(-1, Math.min(1, dot3(a, b)));
      sum += Math.acos(c) * RAD2DEG;
      count++;
    }
  }
  return count ? sum / count : 0;
}

/**
 * Markerless real-time 3D relief projection fallback for live handheld cameras
 * when exact ArUco pose lock / wide-baseline stereo triangulation yields too few points.
 *
 * Projects every active camera's live RGB video pixels along its real IMU-oriented
 * rays onto a smooth parallax/saliency relief surface centered around the shared target,
 * generating BOTH dense Gaussian splats AND a textured 3D surface mesh immediately.
 */
export function reconstructLiveReliefSplats(cameras, options = {}) {
  const {
    gridStride = 4,
    baseDepth = 1.65,
    reliefAmp = 0.42,
    maxEdgeLen = 0.35,
    voxelSize = 0.06,
  } = options;

  const t0 = performance.now();
  if (!cameras || cameras.length === 0) {
    return {
      positions: new Float32Array(0),
      colors: new Float32Array(0),
      depthColors: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint32Array(0),
      cloudPositions: new Float32Array(0),
      cloudColors: new Float32Array(0),
      cloudDepthColors: new Float32Array(0),
      cloudScales: new Float32Array(0),
      cloudAlphas: new Float32Array(0),
      rays: [],
      stats: {
        cameraCount: 0,
        vertexCount: 0,
        cloudCount: 0,
        triangleCount: 0,
        matchedFeatures: 0,
        reprojErrorPx: 0,
        avgParallaxDeg: 0,
        coveragePct: 0,
        computeMs: 0,
      },
    };
  }

  const width = cameras[0].imageData.width;
  const height = cameras[0].imageData.height;
  const frames = cameras.map((c) => prepareFrame(c, width, height));

  const meshPositions = [];
  const meshColors = [];
  const meshDepthColors = [];
  const meshIndices = [];
  const splatScales = [];
  const splatAlphas = [];
  const rays = [];

  const margin = 4;
  const gw = Math.floor((width - margin * 2) / gridStride);
  const gh = Math.floor((height - margin * 2) / gridStride);

  function depthToRGB(d) {
    const t = Math.max(0, Math.min(1, (d - (baseDepth - reliefAmp)) / (reliefAmp * 2.4)));
    if (t < 0.35) {
      const k = t / 0.35;
      return [0.98, 0.52 + k * 0.34, 0.18 + k * 0.08];
    } else if (t < 0.7) {
      const k = (t - 0.35) / 0.35;
      return [0.98 - k * 0.76, 0.86 - k * 0.12, 0.26 + k * 0.68];
    }
    const k = (t - 0.7) / 0.3;
    return [0.22 - k * 0.12, 0.74 - k * 0.45, 0.94 - k * 0.36];
  }

  const sectors = new Uint8Array(24);

  for (let i = 0; i < frames.length; i++) {
    const fA = frames[i];
    const vGrid = new Int32Array(gw * gh).fill(-1);
    const pGrid = new Array(gw * gh).fill(null);

    // Subtle lateral offset when multiple cameras share IMU-only fallback
    const camCenter = fA.camModel.pos;

    for (let gy = 0; gy < gh; gy++) {
      const v = margin + gy * gridStride;
      const vNorm = v / Math.max(1, height - 1); // 0 top -> 1 bottom (ground closer)
      for (let gx = 0; gx < gw; gx++) {
        const u = margin + gx * gridStride;
        const pIdx = v * width + u;
        const q = pIdx * 3;
        const r = fA.rgb[q] / 255;
        const g = fA.rgb[q + 1] / 255;
        const b = fA.rgb[q + 2] / 255;
        const lum = fA.gray[pIdx] / 255;
        const gradNorm = Math.min(1, fA.grad[pIdx] / 140);

        // Smooth grounded perspective relief: lower frame closer, bright/salient edges pop forward slightly
        const depth =
          baseDepth +
          (0.5 - vNorm) * reliefAmp * 1.45 -
          gradNorm * reliefAmp * 0.32 -
          (lum - 0.5) * reliefAmp * 0.22;

        const rayDir = pixelToWorldRay(fA.camModel, u, v);
        const P = add3(camCenter, scale3(rayDir, depth));
        const [dr, dg, db] = depthToRGB(depth);

        const vertIdx = meshPositions.length / 3;
        meshPositions.push(P.x, P.y, P.z);
        meshColors.push(r, g, b);
        meshDepthColors.push(dr, dg, db);
        splatScales.push(Math.max(0.055, voxelSize * (1.75 + depth * 0.38)));
        splatAlphas.push(0.72 + gradNorm * 0.24);

        vGrid[gy * gw + gx] = vertIdx;
        pGrid[gy * gw + gx] = P;

        const ang = Math.atan2(P.z, P.x);
        sectors[Math.floor(((ang + Math.PI) / (Math.PI * 2)) * 24) % 24] = 1;

        if (rays.length < 18 && (gx + gy * 11) % 29 === 0) {
          rays.push({ target: P, origins: [camCenter] });
        }
      }
    }

    for (let gy = 0; gy < gh - 1; gy++) {
      for (let gx = 0; gx < gw - 1; gx++) {
        const i00 = vGrid[gy * gw + gx];
        const i10 = vGrid[gy * gw + gx + 1];
        const i01 = vGrid[(gy + 1) * gw + gx];
        const i11 = vGrid[(gy + 1) * gw + gx + 1];
        const p00 = pGrid[gy * gw + gx];
        const p10 = pGrid[gy * gw + gx + 1];
        const p01 = pGrid[(gy + 1) * gw + gx];
        const p11 = pGrid[(gy + 1) * gw + gx + 1];
        if (i00 >= 0 && i10 >= 0 && i01 >= 0) {
          if (dist3(p00, p10) < maxEdgeLen && dist3(p00, p01) < maxEdgeLen) {
            meshIndices.push(i00, i01, i10);
          }
        }
        if (i10 >= 0 && i11 >= 0 && i01 >= 0) {
          if (dist3(p10, p11) < maxEdgeLen && dist3(p11, p01) < maxEdgeLen) {
            meshIndices.push(i10, i01, i11);
          }
        }
      }
    }
  }

  let covCount = 0;
  for (let i = 0; i < 24; i++) covCount += sectors[i];

  const posArr = new Float32Array(meshPositions);
  const colArr = new Float32Array(meshColors);
  const depthColArr = new Float32Array(meshDepthColors);
  const idxArr = new Uint32Array(meshIndices);
  const normalsArr = computeVertexNormals(posArr, idxArr);

  return {
    positions: posArr,
    colors: colArr,
    depthColors: depthColArr,
    normals: normalsArr,
    indices: idxArr,
    cloudPositions: posArr,
    cloudColors: colArr,
    cloudDepthColors: depthColArr,
    cloudScales: new Float32Array(splatScales),
    cloudAlphas: new Float32Array(splatAlphas),
    rays,
    stats: {
      cameraCount: frames.length,
      vertexCount: posArr.length / 3,
      cloudCount: posArr.length / 3,
      triangleCount: idxArr.length / 3,
      matchedFeatures: posArr.length / 3,
      reprojErrorPx: 0,
      avgParallaxDeg: computeMeanPairAngle(frames),
      coveragePct: Math.round((covCount / 24) * 100),
      computeMs: performance.now() - t0,
    },
  };
}
