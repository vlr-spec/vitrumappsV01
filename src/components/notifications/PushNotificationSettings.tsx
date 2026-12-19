import React, { useCallback, useEffect, useState } from 'react';
import { Bell, BellOff, BellRing, CheckCircle2, AlertTriangle, Smartphone, Loader2, Send } from 'lucide-react';
import { toast } from 'sonner';
import { notificationsRepository } from '../../services/notificationsRepository';
import {
  disablePushNotifications,
  enablePushNotifications,
  getPushStatusSummary,
  isNotificationTestEnabled,
  PushStatusSummary,
} from '../../utils/pushNotifications';

// TEMP-TEST: Remove test notification button & handler after verifying mobile push delivery.
const ENABLE_NOTIFICATION_TEST = isNotificationTestEnabled();

export const PushNotificationSettings: React.FC = () => {
  const [status, setStatus] = useState<PushStatusSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const refresh = useCallback(async () => {
    const summary = await getPushStatusSummary();
    setStatus(summary);
    if (summary.state === 'error' && summary.error) {
      setLastError(summary.error);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleEnable = async () => {
    setBusy(true);
    setFeedback(null);
    setLastError(null);
    try {
      await enablePushNotifications();
      await refresh();
      setFeedback({ kind: 'success', text: 'Push notifications enabled on this device.' });
      toast.success('Push notifications enabled for defect alerts.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to enable push notifications.';
      console.error('[Push] handleEnable error:', err);
      setLastError(msg);
      setFeedback({ kind: 'error', text: msg });
      toast.error(msg);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    setFeedback(null);
    setLastError(null);
    try {
      await disablePushNotifications();
      await refresh();
      setFeedback({ kind: 'success', text: 'Notifications disabled for this device.' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to disable notifications.';
      console.error('[Push] handleDisable error:', err);
      setLastError(msg);
      setFeedback({ kind: 'error', text: msg });
    } finally {
      setBusy(false);
    }
  };

  // TEMP-TEST: Remove this test handler after verifying mobile push delivery.
  const handleSendTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await notificationsRepository.sendTestNotification();
      if (res.ok) {
        setFeedback({ kind: 'success', text: res.detail });
        toast.success(res.detail);
      } else {
        setLastError(res.detail);
        setFeedback({ kind: 'error', text: res.detail });
        toast.error(res.detail);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Test notification failed.';
      console.error('[Push] handleSendTest error:', err);
      setLastError(msg);
      setFeedback({ kind: 'error', text: msg });
      toast.error(msg);
    } finally {
      setTesting(false);
    }
  };

  const effectiveState = lastError && status?.state !== 'enabled' && status?.state !== 'denied'
    ? 'error'
    : status?.state;
  const errorText = lastError || status?.error;

  return (
    <div id="push-notification-settings" className="bg-white p-6 rounded-xl border border-slate-200 shadow-2xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-100 flex items-center justify-center text-blue-700 shrink-0">
            <BellRing className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-900">Mobile Defect Push Alerts</h2>
            <p className="text-xs text-slate-500">
              Receive instant push notifications on this phone or desktop when a Hot &amp; Cold Inspection defect is reported.
            </p>
          </div>
        </div>

        {effectiveState === 'enabled' && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-semibold">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Enabled
          </span>
        )}
        {effectiveState === 'denied' && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-50 text-red-700 border border-red-200 text-[11px] font-semibold">
            <BellOff className="w-3.5 h-3.5" />
            Permission Denied
          </span>
        )}
        {effectiveState === 'error' && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-50 text-red-700 border border-red-200 text-[11px] font-semibold">
            <AlertTriangle className="w-3.5 h-3.5" />
            Error
          </span>
        )}
        {(effectiveState === 'unsupported' || effectiveState === 'ios_needs_home_screen') && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-semibold">
            <AlertTriangle className="w-3.5 h-3.5" />
            Not Supported
          </span>
        )}
        {(effectiveState === 'disabled' || effectiveState === 'not_configured') && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200 text-[11px] font-semibold">
            <Bell className="w-3.5 h-3.5" />
            Off
          </span>
        )}
      </div>

      {effectiveState === 'ios_needs_home_screen' && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
          On iPhone/iPad (iOS 16.4+), push notifications require adding this app to your Home Screen first: tap Safari&apos;s{' '}
          <strong>Share</strong> button, choose <strong>Add to Home Screen</strong>, open Vitrum ERP from the Home Screen icon, and then tap Enable notifications.
        </div>
      )}

      {effectiveState === 'unsupported' && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-700">
          This browser or context does not support Web Push notifications. Use <strong>http://localhost</strong> (desktop Chrome / Android USB port-forward) or an <strong>HTTPS</strong> URL (e.g., Cloudflare Tunnel). Plain LAN IPs like <code>http://192.168.x.x</code> are blocked by browser security rules.
        </div>
      )}

      {effectiveState === 'denied' && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800">
          <strong>Notification permission is blocked.</strong> To unblock: click the lock or site-settings icon left of the URL bar, set <strong>Notifications</strong> to <strong>Allow</strong> (or enable notifications for this app in Android/iPhone Settings), and reload the page.
        </div>
      )}

      {effectiveState === 'not_configured' && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
          Server VAPID keys are not configured yet (<code>VAPID_PUBLIC_KEY</code> / <code>VAPID_PRIVATE_KEY</code> missing on backend).
        </div>
      )}

      {effectiveState === 'error' && errorText && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800">
          <strong>Push error:</strong> {errorText}
        </div>
      )}

      {feedback && feedback.text !== errorText && (
        <div
          className={`rounded-lg px-3 py-2 text-xs font-medium ${
            feedback.kind === 'success'
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-red-50 text-red-700 border border-red-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        {effectiveState === 'enabled' ? (
          <button
            type="button"
            onClick={handleDisable}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BellOff className="w-3.5 h-3.5" />}
            Disable on this device
          </button>
        ) : (
          <button
            type="button"
            onClick={handleEnable}
            disabled={busy || effectiveState === 'unsupported' || effectiveState === 'denied' || effectiveState === 'ios_needs_home_screen'}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bell className="w-3.5 h-3.5" />}
            Enable notifications
          </button>
        )}

        {/* TEMP-TEST: Remove this button once mobile push notifications are verified. */}
        {ENABLE_NOTIFICATION_TEST && (
          <button
            type="button"
            onClick={handleSendTest}
            disabled={testing || effectiveState !== 'enabled'}
            title={
              effectiveState !== 'enabled'
                ? 'Enable notifications on this device first before sending a test push'
                : 'Send a temporary test defect push notification to this device'
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            Send test notification
          </button>
        )}
      </div>

      <p className="flex items-start gap-1.5 text-[11px] text-slate-500 pt-1 border-t border-slate-100">
        <Smartphone className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
        <span>
          <strong>iPhone note:</strong> On iOS 16.4+, tap Share &rarr; <em>Add to Home Screen</em> first, then open Vitrum ERP from your Home Screen before enabling notifications.
        </span>
      </p>
    </div>
  );
};
