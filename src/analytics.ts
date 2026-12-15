
import posthog from 'posthog-js'

const apiKey = import.meta.env.VITE_POSTHOG_KEY

console.log('PostHog API key exists:', Boolean(apiKey))
console.log('PostHog host:', import.meta.env.VITE_POSTHOG_HOST)

if (apiKey) {
  posthog.init(apiKey, {
    api_host: import.meta.env.VITE_POSTHOG_HOST || 'https://us.i.posthog.com',
    capture_pageview: true,
    autocapture: false,
    disable_session_recording: true,
    persistence: 'localStorage',
  })
}

export type AnalyticsEvent =
  | 'send_started'
  | 'receive_started'
  | 'pwa_share_received'
  | 'pairing_code_submitted'
  | 'pairing_succeeded'
  | 'pairing_failed'
  | 'device_connected'
  | 'device_disconnected'
  | 'file_selected'
  | 'text_share_started'
  | 'transfer_started'
  | 'file_transfer_completed'
  | 'text_transfer_completed'
  | 'transfer_failed'

type AnalyticsProperties = Record<
  string,
  string | number | boolean | null
>

export function track(
  event: AnalyticsEvent,
  properties?: AnalyticsProperties,
) {
  if (!apiKey) return

  posthog.capture(event, {
    ...properties,
    app: 'nearshare',
  })
}

export function identifyAnonymousUser() {
  if (!apiKey) return

  // PostHog creates an anonymous identifier automatically.
  // NearShare does not require user accounts.
  posthog.startSessionRecording?.()
}

export default posthog
