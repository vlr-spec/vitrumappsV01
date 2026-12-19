import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  Menu,
  User,
  Settings,
  LogOut,
  Bell,
  BellOff,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Send,
} from 'lucide-react';
import { toast } from 'sonner';
import { useERP } from '../../context/ERPContext';
import officialLogo from '../../assets/logo';
import { useAuth } from '../../context/AuthContext';
import { MOBILE_SIDEBAR_EVENT } from './Sidebar';
import { notificationsRepository } from '../../services/notificationsRepository';
import {
  enablePushNotifications,
  getPushStatusSummary,
  isNotificationTestEnabled,
  PushStatusSummary,
} from '../../utils/pushNotifications';

// TEMP-TEST: Remove test notification button in user menu after verifying mobile push delivery.
const ENABLE_NOTIFICATION_TEST = isNotificationTestEnabled();

export const Header: React.FC = () => {
  const {
    activeModule,
    setActiveModule,
  } = useERP();
  const { user, logout } = useAuth();

  const [showUserDropdown, setShowUserDropdown] = useState(false);
  const [pushSummary, setPushSummary] = useState<PushStatusSummary | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);

  const refreshPushSummary = useCallback(async () => {
    const summary = await getPushStatusSummary();
    setPushSummary(summary);
    if (summary.state === 'error' && summary.error) {
      setPushError(summary.error);
    }
  }, []);

  useEffect(() => {
    if (showUserDropdown) {
      void refreshPushSummary();
    }
  }, [showUserDropdown, refreshPushSummary]);

  const handleEnableFromMenu = async () => {
    setPushBusy(true);
    setPushError(null);
    try {
      await enablePushNotifications();
      await refreshPushSummary();
      toast.success('Push notifications enabled on this device.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to enable notifications.';
      console.error('[Push] Header menu enable failed:', err);
      setPushError(msg);
      toast.error(msg);
      await refreshPushSummary();
    } finally {
      setPushBusy(false);
    }
  };

  // TEMP-TEST: Remove test notification handler after verifying mobile push delivery.
  const handleSendTestFromMenu = async () => {
    setTestBusy(true);
    try {
      const res = await notificationsRepository.sendTestNotification();
      if (res.ok) toast.success(res.detail);
      else toast.error(res.detail);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Test notification failed.';
      console.error('[Push] Header menu test failed:', err);
      toast.error(msg);
    } finally {
      setTestBusy(false);
    }
  };

  const userName = user?.employee_name ?? 'User';
  const userRole = user?.role ?? 'Employee';
  const userEmail = user?.email ?? 'No email provided';
  const userDepartment = user?.department ?? 'General';
  const userInitials = userName
    .split(' ')
    .filter(Boolean)
    .map((name) => name[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || 'U';

  return (
    <header className="app-header h-16 bg-white border-b border-slate-200 px-4 md:px-6 flex items-center justify-between sticky top-0 z-40 shadow-xs">
      {/* Left: Brand Logo & Title */}
      <div className="flex items-center gap-2">
        {/* Mobile-only hamburger: opens the sidebar drawer (hidden on desktop). */}
        <button
          type="button"
          className="mobile-nav-toggle"
          aria-label="Open navigation"
          title="Open navigation"
          onClick={() => window.dispatchEvent(new Event(MOBILE_SIDEBAR_EVENT))}
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="brand-block flex items-center gap-3 min-w-56">
          <div className="w-15 h-10 flex items-center justify-center overflow-hidden shadow-xs">
            <img src={officialLogo} alt="Empire Industries" className="w-full h-full object-contain" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-900 leading-none tracking-tight">VITRUM GLASS</h1>
            <span className="brand-sub text-[10px] uppercase font-semibold text-slate-400 tracking-wider">
              ERP SYSTEM
            </span>
          </div>
        </div>
      </div>

      {/* Center: Current Module Name */}
      <div className="hidden md:flex items-center justify-center flex-1">
        <h2 className="text-3xl font-bold text-blue-900 bg-slate-50 px-5 py-1.5 rounded-full border border-slate-200/80">
          {activeModule === 'Quality Control' ? 'Hourly Production Report' : activeModule}
        </h2>
      </div>

      {/* Right: Search, Profile */}
      <div className="flex items-center gap-3">

        {/* User Profile Avatar & Dropdown */}
        <div className="relative">
          <button
            onClick={() => setShowUserDropdown(!showUserDropdown)}
            className="flex items-center gap-2.5 p-1 rounded-lg hover:bg-slate-100 transition-colors"
          >
            <div className="w-8 h-8 rounded-full bg-blue-600 text-white font-bold text-xs flex items-center justify-center ring-2 ring-blue-100">
              {userInitials}
            </div>
            <div className="hidden lg:block text-left">
              <p className="text-xs font-semibold text-slate-900 leading-tight">{userName}</p>
              <p className="text-[10px] text-slate-400 leading-tight">{userRole}</p>
            </div>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
          </button>

          {showUserDropdown && (
            <div className="absolute right-0 top-11 w-64 bg-white border border-slate-200 rounded-xl shadow-xl z-50 p-2 animate-in fade-in-50">
              <div className="p-2 border-b border-slate-100">
                <p className="text-xs font-bold text-slate-900">{userName}</p>
                <p className="text-[11px] text-slate-500">{userEmail}</p>
                <span className="inline-block mt-1 px-2 py-0.5 bg-blue-50 text-blue-700 rounded text-[10px] font-semibold">
                  {userDepartment}
                </span>
              </div>

              <div className="py-1">
                <button
                  onClick={() => {
                    setActiveModule('Profile');
                    setShowUserDropdown(false);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 rounded-lg transition-colors"
                >
                  <User className="w-4 h-4 text-slate-400" />
                  Profile Details
                </button>

                <button
                  onClick={() => {
                    setActiveModule('Settings');
                    setShowUserDropdown(false);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 rounded-lg transition-colors"
                >
                  <Settings className="w-4 h-4 text-slate-400" />
                  Settings
                </button>

                <div className="my-1 border-t border-slate-100 pt-1.5 px-2 pb-1 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Defect Alerts
                    </span>
                    {pushSummary?.state === 'enabled' && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700">
                        <CheckCircle2 className="w-3 h-3" /> Enabled
                      </span>
                    )}
                    {pushSummary?.state === 'denied' && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-red-700">
                        <BellOff className="w-3 h-3" /> Blocked
                      </span>
                    )}
                    {(pushSummary?.state === 'unsupported' || pushSummary?.state === 'ios_needs_home_screen') && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-700">
                        <AlertTriangle className="w-3 h-3" /> Not supported
                      </span>
                    )}
                    {(pushError || pushSummary?.state === 'error') && pushSummary?.state !== 'enabled' && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-red-700">
                        <AlertTriangle className="w-3 h-3" /> Error
                      </span>
                    )}
                  </div>

                  {pushSummary?.state === 'denied' && (
                    <p className="text-[10px] text-red-700 leading-snug">
                      Blocked in browser settings. Click the lock/tune icon next to the URL bar, set Notifications to Allow, then reload.
                    </p>
                  )}
                  {(pushError || pushSummary?.error) && (
                    <p className="text-[10px] text-red-700 leading-snug break-words">
                      {pushError || pushSummary?.error}
                    </p>
                  )}

                  {pushSummary?.state !== 'enabled' && (
                    <button
                      type="button"
                      onClick={handleEnableFromMenu}
                      disabled={
                        pushBusy ||
                        pushSummary?.state === 'denied' ||
                        pushSummary?.state === 'unsupported' ||
                        pushSummary?.state === 'ios_needs_home_screen'
                      }
                      className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors disabled:opacity-50"
                    >
                      {pushBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bell className="w-3.5 h-3.5" />}
                      Enable notifications
                    </button>
                  )}

                  {/* TEMP-TEST: Remove after verifying mobile push notifications. */}
                  {ENABLE_NOTIFICATION_TEST && (
                    <button
                      type="button"
                      onClick={handleSendTestFromMenu}
                      disabled={testBusy || pushSummary?.state !== 'enabled'}
                      className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg transition-colors disabled:opacity-50"
                    >
                      {testBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      Send test notification
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setActiveModule('Profile');
                      setShowUserDropdown(false);
                      setTimeout(() => {
                        document.getElementById('push-notification-settings')?.scrollIntoView({ behavior: 'smooth' });
                      }, 80);
                    }}
                    className="w-full text-left px-1 py-0.5 text-[11px] font-medium text-blue-700 hover:underline"
                  >
                    Notification preferences &rarr;
                  </button>
                </div>
              </div>

              <div className="pt-1 border-t border-slate-100">
                <button
                  onClick={() => {
                    setShowUserDropdown(false);
                    void logout();
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-xs text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                >
                  <LogOut className="w-4 h-4" />
                  Sign Out of ERP
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
