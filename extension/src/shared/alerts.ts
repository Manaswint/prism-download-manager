/** Which downloads the browser tells about when they end. Kept in this browser. */
export const ALERTS_KEY = 'prism.alerts';
export type Alerts = 'all' | 'failed' | 'off';
export const normalizeAlerts = (v: unknown): Alerts => (v === 'failed' || v === 'off' ? v : 'all');
