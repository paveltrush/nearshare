declare global {
  interface Window {
    gtag?: (
      command: string,
      eventName: string,
      params: Record<string, string | number>
    ) => void
  }
}

const CONVERSION_ID =  import.meta.env.VITE_GOOGLE_ADS_CONVERSION_ID

const FILE_CONVERSION_ID = `${CONVERSION_ID}/FILE_LABEL`
const TEXT_CONVERSION_ID = `${CONVERSION_ID}/TEXT_LABEL`

export function trackFileConversion() {
  window.gtag?.('event', 'conversion', {
    send_to: FILE_CONVERSION_ID,
    value: 1,
    currency: 'CAD',
  })
}

export function trackTextConversion() {
  window.gtag?.('event', 'conversion', {
    send_to: TEXT_CONVERSION_ID,
    value: 1,
    currency: 'CAD',
  })
}