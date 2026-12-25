
import { StrictMode, Suspense, lazy, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './analytics/posthog.ts'
import App from './App.tsx'

// Static pages are code-split so they don't add weight to the main app bundle.
const staticPages: Record<string, ComponentType> = {
  '/about': lazy(() => import('./pages/AboutPage.tsx')),
  '/privacy': lazy(() => import('./pages/PrivacyPolicyPage.tsx')),
}

const path = window.location.pathname.replace(/\/+$/, '') || '/'
const Page = staticPages[path] ?? App

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  </StrictMode>,
)

if ('serviceWorker' in navigator && (window.isSecureContext || import.meta.env.DEV)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.error('NearShare service worker registration failed:', error)
    })
  })
}
