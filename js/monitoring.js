'use strict';

import { getSupabaseClient } from './supabase.js';

const APP_VERSION = 'v51';
const MAX_EVENTS_PER_MINUTE = 10;
const MAX_ANALYTICS_PER_MINUTE = 20;
const recentAnalytics = [];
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

export async function recordProductAnalytics(eventType, featureKey = null) {
  const allowedFeatures = [
    'add_expense', 'add_income', 'add_debt', 'view_history',
    'history_filter', 'backup_export', 'backup_import', 'settings_open'
  ];
  if (!navigator.onLine) return;
  if (eventType !== 'app_session' && (eventType !== 'feature_used' || !allowedFeatures.includes(featureKey))) return;

  const now = Date.now();
  while (recentAnalytics.length && now - recentAnalytics[0] > 60000) recentAnalytics.shift();
  if (recentAnalytics.length >= MAX_ANALYTICS_PER_MINUTE) return;
  recentAnalytics.push(now);

  try {
    const client = getSupabaseClient();
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    const userId = sessionData?.session?.user?.id;
    if (sessionError || !userId) return;

    const { error } = await client.from('app_analytics_events').insert({
      user_id: userId,
      event_type: eventType,
      feature_key: eventType === 'feature_used' ? featureKey : null,
      app_version: APP_VERSION,
      browser_family: browserFamily(),
      device_type: deviceType()
    });
    if (error) console.warn('Product analytics could not be submitted.');
  } catch {
    // Product analytics must never interfere with normal application behavior.
  }
}


const SECURITY_EVENT_TYPES = new Set([
  'cloud_sign_in_failed', 'cloud_sign_in_succeeded',
  'password_reset_requested', 'password_reset_completed', 'cloud_password_changed',
  'pin_failed', 'pin_lockout_started', 'pin_unlocked', 'pin_reset_completed',
  'biometric_failed', 'biometric_succeeded'
]);
const recentSecurityEvents = [];

// Client-observed telemetry only. Never send credentials, identifiers,
// error messages, IP addresses, biometric data or recovery material.
export async function recordSecurityEvent(eventType, eventSource) {
  if (!SECURITY_EVENT_TYPES.has(eventType)) return;
  if (!['cloud_auth', 'device_pin', 'biometric'].includes(eventSource)) return;
  if (!navigator.onLine) return;
  const now = Date.now();
  while (recentSecurityEvents.length && now - recentSecurityEvents[0] > 60000) recentSecurityEvents.shift();
  if (recentSecurityEvents.length >= 20) return;
  recentSecurityEvents.push(now);
  try {
    const client = getSupabaseClient();
    const { data, error } = await client.auth.getSession();
    const userId = data?.session?.user?.id;
    if (error || !userId) return;
    await client.from('security_events').insert({
      user_id: userId, event_type: eventType, event_source: eventSource
    });
  } catch {
    // Telemetry must never interfere with normal application behavior.
  }
}
