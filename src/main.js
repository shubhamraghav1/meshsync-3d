import './styles/main.css';
import { mountHubView } from './views/hubView.js';
import { mountCameraView } from './views/cameraView.js';
import { mountMarkerView } from './views/markerView.js';

const appEl = document.getElementById('app');
let currentCleanup = null;

// Toast notification helper
let toastRoot = document.querySelector('.toast-container');
if (!toastRoot) {
  toastRoot = document.createElement('div');
  toastRoot.className = 'toast-container';
  document.body.appendChild(toastRoot);
}

function toast(message, durationMs = 2600) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity 200ms ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

function navigate(hashPath) {
  location.hash = hashPath.startsWith('#') ? hashPath : `#${hashPath}`;
}

function renderRoute() {
  if (typeof currentCleanup === 'function') {
    currentCleanup();
    currentCleanup = null;
  }

  const rawHash = location.hash || '#/';
  const pathOnly = rawHash.split('?')[0].replace(/^#/, '') || '/';

  if (pathOnly === '/camera') {
    currentCleanup = mountCameraView(appEl, navigate, toast);
  } else if (pathOnly === '/marker') {
    currentCleanup = mountMarkerView(appEl, navigate, toast);
  } else {
    currentCleanup = mountHubView(appEl, navigate, toast);
  }
}

window.addEventListener('hashchange', renderRoute);
renderRoute();

// Register service worker for PWA installability
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
