const links = [
  { href: '/about', label: 'About' },
  { href: '/privacy', label: 'Privacy Policy' },
]

function SiteFooter() {
  const currentPath = window.location.pathname.replace(/\/+$/, '') || '/'

  return (
    <footer className="footer">
      <span>NearShare</span>
      <span>Simple file sharing between devices</span>
      <nav className="footer-links" aria-label="Footer">
        {links.map(({ href, label }) => (
          <a key={href} href={href} aria-current={currentPath === href ? 'page' : undefined}>
            {label}
          </a>
        ))}
      </nav>
    </footer>
  )
}

export default SiteFooter
