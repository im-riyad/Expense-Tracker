'use strict';

import { getSupabaseClient } from './supabase.js';

const APP_VERSION = 'v51';
const MAX_EVENTS_PER_MINUTE = 10;
const recentEvents = [];
let initialized = false;

function browserFamily() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua) && !/Edg\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) return 'Safari';
  return 'Other';
}

function deviceType() {
  const ua = navigator.userAgent || '';
  if (/iPad|Tablet/i.test(ua)) return 'tablet';
  if (/Mobi|Android/i.test(ua)) return 'mobile';
  return 'desktop';
}

function safeErrorName(error) {
  const name = error && typeof error.name === 'string' ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(name) ? name : null;
}

export async function recordMonitoringEvent(eventType, error = null) {
  const allowed = [
    'runtime_error',
    'unhandled_rejection',
    'sync_failure',
    'service_worker_failure'
  ];
  if (!allowed.includes(eventType) || !navigator.onLine) return;

  const now = Date.now();
  while (recentEvents.length && now - recentEvents[0] > 60000) recentEvents.shift();
  if (recentEvents.length >= MAX_EVENTS_PER_MINUTE) return;
  recentEvents.push(now);

  try {
    const client = getSupabaseClient();
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    if (sessionError || !sessionData?.session?.user?.id) return;

    const { error: insertError } = await client.from('app_monitoring_events').insert({
      user_id: sessionData.session.user.id,
      event_type: eventType,
      app_version: APP_VERSION,
      browser_family: browserFamily(),
      device_type: deviceType(),
      error_name: safeErrorName(error)
    });
    if (insertError) {
      console.warn('Operational telemetry could not be submitted.');
    }
  } catch {
    // Monitoring must never interfere with normal application behavior.
  }
}

export function initializeMonitoring() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  window.addEventListener('error', event => {
    void recordMonitoringEvent('runtime_error', event.error);
  });

  window.addEventListener('unhandledrejection', event => {
    void recordMonitoringEvent('unhandled_rejection', event.reason);
  });
}
