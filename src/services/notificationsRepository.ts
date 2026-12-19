import { apiFetch } from '../utils/api';

export interface VapidPublicKeyResponse {
  public_key: string;
  configured: boolean;
}

export interface PushRecipientItem {
  employee_id: string;
  employee_name: string;
  department: string;
  role: string;
  has_subscription: boolean;
  subscription_count: number;
}

export interface DefectAlertItemInput {
  section: number;
  cavity: string;
  defect_type: string;
  mould?: string;
  remark?: string;
}

export interface DefectAlertCreateRequest {
  machine_no: number;
  date: string;
  shift: number | string;
  hour_slot: string;
  defects: DefectAlertItemInput[];
  recipient_user_ids: string[];
  note?: string;
}

export interface DefectAlertRecipientResult {
  user_id: string;
  employee_name?: string | null;
  status: string;
  error?: string | null;
  subscription_count: number;
}

export interface DefectAlertCreateResponse {
  alert_id: number;
  queued_count: number;
  skipped_count: number;
  failed_count: number;
  results: DefectAlertRecipientResult[];
}

export interface HourlyHotEndRowPayload {
  section: number;
  cavity: string;
  mould?: string;
  weight?: string;
  defects: string[];
  remark?: string;
}

export interface HourlyHotEndSaveRequest {
  machine_no: number;
  date: string;
  shift: number | string;
  product?: string;
  hour_slot: string;
  production_shift_incharge?: string;
  qa_executive?: string;
  hot_end_checker?: string;
  machine_operator?: string;
  production_shift_incharge_id?: string;
  qa_executive_id?: string;
  hot_end_checker_id?: string;
  machine_operator_id?: string;
  rows: HourlyHotEndRowPayload[];
  recipient_user_ids?: string[];
}

export interface HourlyHotEndSaveResponse {
  ok: boolean;
  saved_rows: number;
  alerted_defects_count: number;
  notified_users_count: number;
  notified_users: string[];
  unreachable_recipients: DefectAlertRecipientResult[];
  used_fallback: boolean;
  notification_failed: boolean;
  notification_warning?: string | null;
  staff_saved?: boolean;
  staff_warning?: string | null;
  message: string;
}

export interface HourlyHotEndShiftStaffResponse {
  shift: number;
  production_shift_incharge: string;
  qa_executive: string;
  hot_end_checker: string;
  machine_operator: string;
}

export interface HourlyHotEndSlotEntryResponse {
  hour_slot: string;
  shift: string;
  section: number;
  cavity: string;
  mould: string;
  weight: string;
  defects: string[];
  remark: string;
}

export interface HourlyHotEndLoadResponse {
  date: string;
  machine_no: number;
  entries: HourlyHotEndSlotEntryResponse[];
  shift_staff?: HourlyHotEndShiftStaffResponse[];
}

export interface HourlyHotEndRangeEntryResponse extends HourlyHotEndSlotEntryResponse {
  date: string;
  machine_no: number;
}

export interface HourlyHotEndRangeShiftStaffResponse extends HourlyHotEndShiftStaffResponse {
  date: string;
  machine_no: number;
}

export interface HourlyHotEndRangeResponse {
  from_date: string;
  to_date: string;
  entries: HourlyHotEndRangeEntryResponse[];
  shift_staff?: HourlyHotEndRangeShiftStaffResponse[];
}

// TEMP-TEST: Remove this interface and sendTestNotification after verifying mobile push delivery.
export interface PushTestResponse {
  ok: boolean;
  sent_count: number;
  failed_count: number;
  removed_stale_count: number;
  detail: string;
}

export interface JobChangeNotifyRequest {
  machine_no: number;
  date: string;
  shift: number | string;
  hour_slot?: string;
  product?: string;
  end_job_time: string;
  new_job: string;
  mould_set_no: string;
  start_time: string;
}

export interface JobChangeNotifyResponse {
  ok: boolean;
  deduplicated: boolean;
  notified_users_count: number;
  notified_users: string[];
  unreachable_recipients: DefectAlertRecipientResult[];
  notification_failed: boolean;
  notification_warning?: string | null;
  message: string;
}

export const notificationsRepository = {
  getVapidPublicKey: (): Promise<VapidPublicKeyResponse> =>
    apiFetch('/api/notifications/vapid-public-key'),

  subscribe: (subscription: PushSubscription): Promise<{ ok: boolean; subscription_id: number; endpoint: string }> => {
    const json = subscription.toJSON();
    return apiFetch('/api/notifications/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: json.endpoint || subscription.endpoint,
        keys: {
          p256dh: json.keys?.p256dh || '',
          auth: json.keys?.auth || '',
        },
        user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
      }),
    });
  },

  unsubscribe: (endpoint: string): Promise<{ ok: boolean; deleted: boolean }> =>
    apiFetch('/api/notifications/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),

  getRecipients: (): Promise<PushRecipientItem[]> =>
    apiFetch('/api/notifications/recipients'),

  loadHourlyHotEnd: (dateIso: string, machineNo: number, signal?: AbortSignal): Promise<HourlyHotEndLoadResponse> =>
    apiFetch(`/api/inspection/hourly-hot-end?date=${encodeURIComponent(dateIso)}&machine_no=${machineNo}`, { signal }),

  loadHourlyHotEndRange: (fromDateIso: string, toDateIso: string, signal?: AbortSignal): Promise<HourlyHotEndRangeResponse> =>
    apiFetch(
      `/api/inspection/hourly-hot-end/range?from=${encodeURIComponent(fromDateIso)}&to=${encodeURIComponent(toDateIso)}`,
      { signal },
    ),

  saveHourlyHotEnd: (payload: HourlyHotEndSaveRequest): Promise<HourlyHotEndSaveResponse> =>
    apiFetch('/api/inspection/hourly-hot-end/save', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  notifyJobChange: (payload: JobChangeNotifyRequest): Promise<JobChangeNotifyResponse> =>
    apiFetch('/api/inspection/job-change/notify', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sendDefectAlert: (payload: DefectAlertCreateRequest): Promise<DefectAlertCreateResponse> =>
    apiFetch('/api/inspection/defect-alerts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // TEMP-TEST: Remove this method after verifying mobile push delivery.
  sendTestNotification: (): Promise<PushTestResponse> =>
    apiFetch('/api/notifications/test', { method: 'POST' }),
};
