// Dashboard entry, loaded by public/index.html as a classic script at the end of <body>, before the deferred
// Alpine scripts run. The markup calls syncApp() and lineChart() as globals (x-data); createApiClient is exposed
// for the tests. This is the only module with a side effect.
import { createApiClient } from './apiClient.js';
import { syncApp } from './app.js';
import { lineChart } from './lineChart.js';

Object.assign(globalThis, { syncApp, lineChart, createApiClient });
