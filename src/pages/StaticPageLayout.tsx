import { useEffect, type ReactNode } from 'react'
import '../App.css'
import './StaticPage.css'
import SiteFooter from './SiteFooter.tsx'

type StaticPageLayoutProps = {
  title: string
  children: ReactNode
}

function StaticPageLayout({ title, children }: StaticPageLayoutProps) {
  useEffect(() => {
    const previousTitle = document.title
    document.title = title
    return () => {
      document.title = previousTitle
    }
  }, [title])

  return (
    <div className="app static-page">
      <header className="header">
        <a className="brand" href="/" aria-label="NearShare home">
          <span className="brand-icon">N</span>
          <span>NearShare</span>
        </a>
        <a className="page-button" href="/">Open NearShare</a>
      </header>
      <main className="page-main">{children}</main>
      <SiteFooter />
    </div>
  )
}

export default StaticPageLayout
