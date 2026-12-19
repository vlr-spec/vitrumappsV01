import { notificationsRepository } from '../services/notificationsRepository';

export type PushSupportState =
  | 'unsupported'
  | 'ios_needs_home_screen'
  | 'denied'
  | 'not_configured'
  | 'enabled'
  | 'disabled'
  | 'error';

export interface PushStatusSummary {
  state: PushSupportState;
  endpoint: string | null;
  error?: string | null;
  isIos: boolean;
  isStandalone: boolean;
}

// TEMP-TEST: Helper flag for showing temporary "Send test notification" UI.
export const isNotificationTestEnabled = (): boolean =>
  String(import.meta.env.VITE_ENABLE_NOTIFICATION_TEST ?? '').trim().toLowerCase() === 'true';

export const isIosDevice = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
};

export const isStandalonePwa = (): boolean => {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return Boolean(nav.standalone) || window.matchMedia?.('(display-mode: standalone)').matches === true;
};

export const isPushSupportedInBrowser = (): boolean =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

export function getServiceWorkerPath(): { swPath: string; scope: string } {
  const base = import.meta.env.BASE_URL || '/';
  const normalizedScope = base.endsWith('/') ? base : `${base}/`;
  return {
    swPath: `${normalizedScope}sw.js`,
    scope: normalizedScope,
  };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  const { swPath, scope } = getServiceWorkerPath();
  try {
    const reg = await navigator.serviceWorker.register(swPath, { scope });
    return reg;
  } catch (err) {
    console.error('[Push] Service worker registration failed:', swPath, err);
    return null;
  }
}

export async function getPushStatusSummary(): Promise<PushStatusSummary> {
  const ios = isIosDevice();
  const standalone = isStandalonePwa();

  if (ios && !standalone && !isPushSupportedInBrowser()) {
    return { state: 'ios_needs_home_screen', endpoint: null, isIos: true, isStandalone: false };
  }

  if (!isPushSupportedInBrowser()) {
    return { state: 'unsupported', endpoint: null, isIos: ios, isStandalone: standalone };
  }

  if (Notification.permission === 'denied') {
    return { state: 'denied', endpoint: null, isIos: ios, isStandalone: standalone };
  }

  let vapidConfigured = false;
  try {
    const keyResp = await notificationsRepository.getVapidPublicKey();
    vapidConfigured = keyResp.configured && Boolean(keyResp.public_key);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to check notification configuration.';
    console.error('[Push] Failed to fetch VAPID public key:', err);
    return {
      state: 'error',
      endpoint: null,
      error: message,
      isIos: ios,
      isStandalone: standalone,
    };
  }

  const { swPath, scope } = getServiceWorkerPath();
  let reg: ServiceWorkerRegistration | null = null;
  try {
    reg = await navigator.serviceWorker.register(swPath, { scope });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Service worker registration failed.';
    console.error('[Push] Service worker registration failed:', swPath, err);
    return {
      state: 'error',
      endpoint: null,
      error: message,
      isIos: ios,
      isStandalone: standalone,
    };
  }

  let existingSub: PushSubscription | null = null;
  try {
    existingSub = await reg.pushManager.getSubscription();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to read push subscription.';
    console.error('[Push] PushManager.getSubscription failed:', err);
    return {
      state: 'error',
      endpoint: null,
      error: message,
      isIos: ios,
      isStandalone: standalone,
    };
  }

  if (!vapidConfigured) {
    return {
      state: 'not_configured',
      endpoint: existingSub?.endpoint ?? null,
      isIos: ios,
      isStandalone: standalone,
    };
  }

  if (existingSub) {
    return {
      state: 'enabled',
      endpoint: existingSub.endpoint,
      isIos: ios,
      isStandalone: standalone,
    };
  }

  return { state: 'disabled', endpoint: null, isIos: ios, isStandalone: standalone };
}

/**
 * Enable Web Push notifications on the current device.
 * Calls Notification.requestPermission() synchronously before any await so
 * browsers (including iOS Safari 16.4+ & Android Chrome) treat it as a direct
 * user gesture from the click handler.
 */
export async function enablePushNotifications(): Promise<PushSubscription> {
  if (!isPushSupportedInBrowser()) {
    const errMsg =
      isIosDevice() && !isStandalonePwa()
        ? 'On iPhone/iPad, tap Share -> "Add to Home Screen" first, then open from the Home Screen icon.'
        : 'Push notifications are not supported in this browser or context (use http://localhost or HTTPS).';
    console.error('[Push] Browser unsupported:', errMsg);
    throw new Error(errMsg);
  }

  // Must invoke requestPermission() synchronously from the click event before any await
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    const errMsg =
      permission === 'denied'
        ? 'Notification permission is denied. Click the lock/tune icon in your browser address bar, set Notifications to Allow, and reload.'
        : 'Notification permission prompt was dismissed.';
    console.error('[Push] Permission not granted:', permission);
    throw new Error(errMsg);
  }

  const { swPath, scope } = getServiceWorkerPath();
  let reg: ServiceWorkerRegistration;
  try {
    reg = await navigator.serviceWorker.register(swPath, { scope });
    await navigator.serviceWorker.ready;
  } catch (err) {
    console.error('[Push] Service worker registration/ready failed:', swPath, err);
    throw new Error(
      err instanceof Error ? `Service worker error (${swPath}): ${err.message}` : `Failed to register ${swPath}`
    );
  }

  const { public_key, configured } = await notificationsRepository.getVapidPublicKey();
  if (!configured || !public_key) {
    const errMsg = 'Server VAPID keys are not configured (set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in Backend/.env).';
    console.error('[Push]', errMsg);
    throw new Error(errMsg);
  }

  let subscription = await reg.pushManager.getSubscription();
  if (!subscription) {
    try {
      const appServerKey = urlBase64ToUint8Array(public_key);
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey.buffer as ArrayBuffer,
      });
    } catch (err) {
      console.error('[Push] PushManager.subscribe failed:', err);
      throw new Error(err instanceof Error ? `Push subscription failed: ${err.message}` : 'Push subscription failed.');
    }
  }

  try {
    await notificationsRepository.subscribe(subscription);
  } catch (err) {
    console.error('[Push] POST /api/notifications/subscribe failed:', err);
    throw err instanceof Error ? err : new Error('Failed to save push subscription on server.');
  }

  return subscription;
}

export async function disablePushNotifications(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return;
    const existing = await reg.pushManager.getSubscription();
    if (!existing) return;
    await notificationsRepository.unsubscribe(existing.endpoint).catch((err) => {
      console.error('[Push] Unsubscribe API error:', err);
    });
    await existing.unsubscribe();
  } catch (err) {
    console.error('[Push] Disable notifications failed:', err);
    throw err;
  }
}
