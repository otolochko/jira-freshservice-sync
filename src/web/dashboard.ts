// Dashboard entry, loaded by public/index.html as a classic script at the end of <body>, before the deferred
// Alpine script runs. Alpine is the CSP build: x-data names resolve only through Alpine.data, never through
// globals, so the components are registered on alpine:init, which Alpine dispatches before it starts.
// syncApp, lineChart and createApiClient are also assigned to globalThis for the tests, which run this bundle in a
// VM. This is the only module with a side effect.
import type { AlpineGlobal } from './alpine.js';
import { createApiClient } from './apiClient.js';
import { syncApp } from './app.js';
import { lineChart } from './lineChart.js';
import { searchSelect } from './searchSelect.js';

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('alpine:init', () => {
    const Alpine = (window as unknown as { Alpine: AlpineGlobal }).Alpine;
    // Wrapped, so arguments Alpine passes never reach syncApp's `api` parameter.
    Alpine.data('syncApp', () => syncApp());
    Alpine.data('lineChart', lineChart);
    Alpine.data('searchSelect', searchSelect);
  });
}

Object.assign(globalThis, { syncApp, lineChart, createApiClient });
