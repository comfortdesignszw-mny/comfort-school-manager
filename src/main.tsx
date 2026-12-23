import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { registerSW } from 'virtual:pwa-register';

// Suppress html2canvas oklch parsing error spam
const originalConsoleError = console.error;
console.error = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('oklch')) {
    return;
  }
  if (args[0] instanceof Error && args[0].message.includes('oklch')) {
    return;
  }
  originalConsoleError(...args);
};

// Register the service worker only in production; clear stale dev service workers
if (import.meta.env.PROD) {
  const updateSW = registerSW({
    immediate: false,
    onNeedRefresh() {
      window.dispatchEvent(
        new CustomEvent('comfort:sw-update-available', {
          detail: {
            applyUpdate: () => {
              void updateSW(true);
            },
          },
        })
      );
    },
    onOfflineReady() {
      // Offline app shell cached without touching API data
    },
  });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    for (const registration of registrations) {
      registration.unregister();
    }
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
