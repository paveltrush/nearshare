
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

      capture_exceptions: {
        capture_unhandled_errors: true,
        capture_unhandled_rejections: true,
        capture_console_errors: false,
      },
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
  | 'file_picker_opened'
  | 'text_share_started'
  | 'file_accepted_by_user'
  | 'transfer_started'
  | 'file_transfer_completed'
  | 'text_transfer_completed'
  | 'transfer_failed'
  | 'exit_survey_shown'
  | 'exit_survey_submitted'
  | 'exit_survey_dismissed'
  | 'file_transfer_cancelled'
  | 'file_transfer_resumed'
  | 'connection_route_detected'

type AnalyticsProperties = Record<
  string,
  string | number | boolean | null
>

export type ErrorContext = {
  source:
  | 'websocket'
  | 'webrtc'
  | 'file_transfer'
  | 'text_transfer'
  | 'storage'
  | 'pwa'
  | 'application'
  action?: string
  screen?: string
  error_code?: string
  message?: string
}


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


export function trackError(
  error: unknown,
  context: ErrorContext,
) {
  if (!apiKey) return

  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown error'

  posthog.capture('app_error', {
    app: 'nearshare',
    ...context,
    error_name: error instanceof Error ? error.name : 'UnknownError',
    error_message: message.slice(0, 300),
  })
}

export function identifyAnonymousUser() {
  if (!apiKey) return

  // PostHog creates an anonymous identifier automatically.
  // NearShare does not require user accounts.
  posthog.startSessionRecording?.()
}

export default posthog
