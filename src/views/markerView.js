/**
 * Printable & On-Screen ArUco 4x4 Calibration Marker Sheet (`/#/marker`).
 *
 * Placing Marker #0 flat on a table or floor lets every phone camera detect the
 * same world origin (0,0,0) and auto-compute its exact 3D distance & orientation.
 */
import { createIcons, ArrowLeft, Printer, Download } from 'lucide';
import { drawMarkerToCanvas } from '../engine/arucoDetector.js';

export function mountMarkerView(container, navigate) {
  let sizeCm = 22;

  container.innerHTML = `
    <div class="marker-page">
      <div class="marker-toolbar">
        <button class="btn" id="btn-marker-back">
          <i data-lucide="arrow-left" style="width:14px;height:14px;"></i> Back to Hub
        </button>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <label style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:8px;">
            Marker Size:
            <select id="marker-size-select" class="select-input" style="width:105px;">
              <option value="15">15 cm</option>
              <option value="22" selected>22 cm</option>
              <option value="30">30 cm</option>
              <option value="36">36 cm</option>
            </select>
          </label>
          <button class="btn" id="btn-marker-dl">
            <i data-lucide="download" style="width:14px;height:14px;"></i> Save PNG
          </button>
          <button class="btn btn-primary" id="btn-marker-print">
            <i data-lucide="printer" style="width:14px;height:14px;"></i> Print Sheet
          </button>
        </div>
      </div>

      <div class="marker-sheet">
        <h1>MeshSync 3D — Calibration Marker Sheet</h1>
        <p class="sub">
          Print at <strong>100% scale</strong> (do not shrink to fit) or display flat on a tablet/laptop screen.
          Match the measured black outer border width to the <strong>Marker Size</strong> setting in the Hub.
        </p>

        <div class="marker-grid-display">
          <div class="marker-tile">
            <canvas id="marker-canvas-0"></canvas>
            <div style="font-family:var(--font-mono);font-size:13px;font-weight:600;">
              ORIGIN MARKER · ID 0 (<span id="marker-dim-label">${sizeCm} × ${sizeCm} cm</span>)
            </div>
            <div style="font-size:11.5px;color:#6b7280;">
              Place flat in center of scene (Y = 0). Keep entire black border visible to all cameras.
            </div>
          </div>
        </div>

        <div style="display:flex;justify-content:center;gap:28px;flex-wrap:wrap;border-top:1px solid #e5e7eb;padding-top:20px;">
          <div class="marker-tile">
            <canvas id="marker-canvas-1"></canvas>
            <span style="font-family:var(--font-mono);font-size:11px;color:#4b5563;">REF · ID 1</span>
          </div>
          <div class="marker-tile">
            <canvas id="marker-canvas-2"></canvas>
            <span style="font-family:var(--font-mono);font-size:11px;color:#4b5563;">REF · ID 2</span>
          </div>
          <div class="marker-tile">
            <canvas id="marker-canvas-3"></canvas>
            <span style="font-family:var(--font-mono);font-size:11px;color:#4b5563;">REF · ID 3</span>
          </div>
        </div>

        <div style="margin-top:22px;font-size:11.5px;color:#4b5563;text-align:left;max-width:640px;margin-inline:auto;">
          <strong>Quick Calibration Tips:</strong>
          <ul style="margin:6px 0 0 18px;padding:0;line-height:1.6;">
            <li>Place Marker 0 flat on the table/floor near the objects you want to reconstruct.</li>
            <li>Keep cameras at 25°–90° angular separation from each other for the lowest triangulation error.</li>
            <li>Once a camera locks onto Marker 0, its 3D position and distance update automatically in the Hub.</li>
          </ul>
        </div>
      </div>
    </div>
  `;

  createIcons({ icons: { ArrowLeft, Printer, Download }, root: container });

  function renderMarkers() {
    drawMarkerToCanvas(container.querySelector('#marker-canvas-0'), 0, 340, 1);
    drawMarkerToCanvas(container.querySelector('#marker-canvas-1'), 1, 140, 1);
    drawMarkerToCanvas(container.querySelector('#marker-canvas-2'), 2, 140, 1);
    drawMarkerToCanvas(container.querySelector('#marker-canvas-3'), 3, 140, 1);
    container.querySelector('#marker-dim-label').textContent = `${sizeCm} × ${sizeCm} cm`;
  }

  renderMarkers();

  container.querySelector('#marker-size-select').addEventListener('change', (e) => {
    sizeCm = Number(e.target.value);
    renderMarkers();
  });

  container.querySelector('#btn-marker-back').addEventListener('click', () => navigate('/'));
  container.querySelector('#btn-marker-print').addEventListener('click', () => window.print());
  container.querySelector('#btn-marker-dl').addEventListener('click', () => {
    const hiRes = document.createElement('canvas');
    drawMarkerToCanvas(hiRes, 0, 1024, 1);
    const a = document.createElement('a');
    a.href = hiRes.toDataURL('image/png');
    a.download = `meshsync-aruco-id0-${sizeCm}cm.png`;
    a.click();
  });

  return () => {};
}
