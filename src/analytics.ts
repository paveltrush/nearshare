
import posthog from 'posthog-js';

const apiKey = import.meta.env.VITE_POSTHOG_KEY;

if (apiKey) {
  posthog.init(apiKey, {
    api_host: import.meta.env.VITE_POSTHOG_HOST,
    capture_pageview: true,

    // Start with explicit event tracking.
    // Avoid automatically capturing form values or user interactions.
    autocapture: false,

    // Enable only after reviewing privacy and consent requirements.
    disable_session_recording: true,
  });
}

export type AnalyticsEvent =
  | 'send_started'
  | 'receive_started'
  | 'pairing_code_submitted'
  | 'device_connected'
  | 'file_selected'
  | 'text_share_started'
  | 'transfer_started'
  | 'transfer_completed'
  | 'transfer_failed'
  | 'device_disconnected';

export function track(
  event: AnalyticsEvent,
  properties?: Record<string, string | number | boolean | null>
) {
  if (!apiKey) return;

  posthog.capture(event, properties);
}

export default posthog;
