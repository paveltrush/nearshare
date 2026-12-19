
import { useEffect, useState } from 'react'
import { track } from '../analytics/posthog'
import './ExitSurvey.css'

const STORAGE_KEY = 'nearshare.exit-survey-completed'
const DELAY = 2 * 60 * 1000

const reasons = [
  'Everything is fine',
  'Not interested in file/text sharing',
  "I don't understand how it works",
  'My file/text transfer failed',
  'Other',
] as const

type ExitReason = (typeof reasons)[number]

export default function ExitSurvey() {
  const [isOpen, setIsOpen] = useState(false)
  const [reason, setReason] = useState<ExitReason | ''>('')

  useEffect(() => {
    if (localStorage.getItem(STORAGE_KEY)) return

    let elapsed = 0
    let lastStarted = document.visibilityState === 'visible'
      ? Date.now()
      : null

    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') {
        lastStarted = null
        return
      }

      if (lastStarted === null) {
        lastStarted = Date.now()
        return
      }

      elapsed += Date.now() - lastStarted
      lastStarted = Date.now()

      if (elapsed >= DELAY) {
        window.clearInterval(interval)
        setIsOpen(true)
        track('exit_survey_shown')
      }
    }, 1000)

    return () => window.clearInterval(interval)
  }, [])

  const dismiss = () => {
    localStorage.setItem(STORAGE_KEY, 'true')
    track('exit_survey_dismissed')
    setIsOpen(false)
  }

  const submit = () => {
    if (!reason) return

    localStorage.setItem(STORAGE_KEY, 'true')
    track('exit_survey_submitted', { reason })
    setIsOpen(false)
  }

  if (!isOpen) return null

  return (
    <div
      className="exit-survey-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) dismiss()
      }}
    >
      <section
        className="exit-survey-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="exit-survey-title"
        aria-describedby="exit-survey-description"
      >
        <button
          type="button"
          className="exit-survey-close"
          onClick={dismiss}
          aria-label="Close survey"
        >
          ×
        </button>

        <h2 id="exit-survey-title">How is your experience with NearShare?</h2>

        <p id="exit-survey-description">
          Your feedback helps us make NearShare better.
        </p>

        <form onSubmit={submit}>
          <div className="exit-survey-options">
            {reasons.map((item, index) => (
              <label
                className={`exit-survey-option ${
                  reason === item ? 'selected' : ''
                }`}
                key={item}
              >
                <input
                  type="radio"
                  name="exit-reason"
                  value={item}
                  checked={reason === item}
                  onChange={() => setReason(item)}
                  required
                  autoFocus={index === 0}
                />
                <span>{item}</span>
              </label>
            ))}
          </div>

          <button
            type="submit"
            className="exit-survey-submit"
            disabled={!reason}
          >
            Submit feedback
          </button>
        </form>

        <button
          type="button"
          className="exit-survey-dismiss"
          onClick={dismiss}
        >
          No thanks
        </button>
      </section>
    </div>
  )
}
