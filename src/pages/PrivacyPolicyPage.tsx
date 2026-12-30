import StaticPageLayout from './StaticPageLayout.tsx'

const analyticsServices = [
  {
    name: 'PostHog',
    purpose: 'PostHog helps us understand how users interact with NearShare and identify problems with the service.',
    collects: [
      'Pages visited and actions performed.',
      'Features used and transfer-related events.',
      'Browser and device information.',
      'Technical information about errors and performance.',
      'Connection type (direct or relayed) and the network protocol used to reach the relay.',
      'Session and usage identifiers.',
    ],
  },
  {
    name: 'Google Analytics',
    purpose: 'Google Analytics helps us understand general website traffic and usage patterns.',
    collects: [
      'Pages visited.',
      'Traffic sources and referral information.',
      'Browser, device, and operating system information.',
      'Approximate geographic information.',
      'Interactions with the website.',
    ],
  },
]

function PrivacyPolicyPage() {
  return (
    <StaticPageLayout title="Privacy Policy | NearShare">
      <section>
        <h1>Privacy Policy</h1>
        <p className="page-meta">Last updated: December 29, 2026</p>
      </section>

      <section className="page-section">
        <h2>1. Introduction</h2>
        <p>Welcome to NearShare. Your privacy matters to us.</p>
        <p>
          NearShare is a browser-based service that allows you to transfer files, text, and links between your devices
          using a unique sharing code and WebRTC technology.
        </p>
        <p>
          This Privacy Policy explains what information is involved when you use NearShare, how it is handled, and what
          analytics technologies we use to understand and improve the service.
        </p>
        <p>By using NearShare, you acknowledge the practices described in this policy.</p>
      </section>

      <section className="page-section">
        <h2>2. How file and text transfers work</h2>
        <p>NearShare is designed to transfer files and text directly between the devices you connect.</p>
        <p>To establish a connection:</p>
        <ul>
          <li>The receiving device generates a unique sharing code.</li>
          <li>The sending device uses that code to connect to the receiving device.</li>
          <li>NearShare uses a signaling service to help the devices establish a WebRTC connection.</li>
          <li>
            Once the connection is established, files and text are transferred between the connected devices through the
            WebRTC DataChannel, either directly or through a relay.
          </li>
        </ul>
        <h3>Relayed connections</h3>
        <p>
          NearShare prefers a direct connection. If one is not available, for example because of a firewall or network
          restriction, your encrypted files and text are forwarded through a relay (TURN) server that NearShare operates
          on DigitalOcean. The relay cannot decrypt your files or text and does not store them. The app indicates when a
          relayed connection is in use.
        </p>
        <p>
          NearShare does not intend to upload or store the contents of your shared files and text on its servers as part
          of the normal transfer process.
        </p>
        <p>
          Your files and text are encrypted in transit through the WebRTC connection, helping protect their contents
          while they travel between devices. However, no internet-based service can guarantee absolute privacy or
          security in every circumstance. You should avoid transferring sensitive information that requires additional
          security or regulated handling.
        </p>
      </section>

      <section className="page-section">
        <h2>3. Information we collect</h2>
        <p>
          NearShare does not require you to create an account or provide personal information to use its basic
          file-sharing functionality.
        </p>
        <p>
          However, we use analytics services to understand how people interact with NearShare and to improve its
          functionality.
        </p>

        <h3>Analytics information</h3>
        <p>We use the following analytics services:</p>
        {analyticsServices.map((service) => (
          <div key={service.name}>
            <h4>{service.name}</h4>
            <p>{service.purpose}</p>
            <p>It may collect information such as:</p>
            <ul>
              {service.collects.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
        <p>
          These services may use cookies or similar technologies and may process technical identifiers, including IP
          addresses, according to their respective configurations and policies.
        </p>

        <h3>Information used to establish connections</h3>
        <p>
          When two devices connect, NearShare's signaling service processes information necessary to coordinate the
          connection. This may include:
        </p>
        <ul>
          <li>The sharing code and associated session information.</li>
          <li>Connection and WebRTC signaling data.</li>
          <li>Network connection information needed to establish communication.</li>
        </ul>
        <p>
          To find a connection route, your browser contacts a public STUN server operated by Google and, where
          available, the NearShare relay server, even if the connection ends up being direct. These servers receive your
          IP address. The relay uses temporary access credentials linked to your sharing session, and its server logs may
          record IP addresses, session identifiers, connection times, and the amount of data relayed. The devices you
          connect may also learn each other's IP addresses.
        </p>
        <p>
          This information is used to facilitate the connection between devices. It is separate from the contents of the
          files and text being transferred.
        </p>
      </section>

      <section className="page-section">
        <h2>4. Cookies and similar technologies</h2>
        <p>
          NearShare and its analytics providers may use cookies, local storage, or similar technologies to support
          website functionality, remember relevant settings, and collect analytics information.
        </p>
        <p>
          You can manage or disable cookies through your browser settings. Disabling certain technologies may affect
          some website functionality or analytics preferences.
        </p>
      </section>

      <section className="page-section">
        <h2>5. How we use collected information</h2>
        <p>We use collected information to:</p>
        <ul>
          <li>Operate and maintain NearShare.</li>
          <li>Understand how visitors use the website.</li>
          <li>Identify technical issues and improve transfer reliability.</li>
          <li>Measure website traffic and feature usage.</li>
          <li>Improve the user experience.</li>
          <li>Monitor errors and diagnose performance problems.</li>
        </ul>
        <p>We do not use the contents of transferred files or text for advertising or analytics.</p>
      </section>

      <section className="page-section">
        <h2>6. Third-party services</h2>
        <p>NearShare relies on third-party services to provide and improve its functionality, including:</p>
        <ul>
          <li>PostHog — product analytics and usage tracking.</li>
          <li>Google Analytics — website traffic and analytics.</li>
          <li>Google STUN server — helps devices find a connection route.</li>
          <li>DigitalOcean — hosting for NearShare's servers, including the relay.</li>
        </ul>
        <p>These providers may process information according to their own privacy policies.</p>
        <p>You can learn more about their practices here:</p>
        <ul>
          <li>
            <a href="https://posthog.com/privacy" target="_blank" rel="noopener noreferrer">PostHog Privacy Policy</a>
          </li>
          <li>
            <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">Google Privacy Policy</a>
          </li>
          <li>
            <a href="https://www.digitalocean.com/legal/privacy-policy" target="_blank" rel="noopener noreferrer">
              DigitalOcean Privacy Policy
            </a>
          </li>
        </ul>
      </section>

      <section className="page-section">
        <h2>7. Data retention</h2>
        <p>
          NearShare does not intend to retain the contents of files and text transferred between devices on its servers.
        </p>
        <p>
          Analytics information may be retained by PostHog and Google Analytics according to their respective retention
          settings and policies.
        </p>
        <p>Connection-related information may be processed temporarily to establish and maintain sharing sessions.</p>
        <p>
          Relayed data passes through the relay server only while being forwarded. Server logs containing connection
          information may be kept for a limited period for operation, troubleshooting, and abuse prevention.
        </p>
      </section>

      <section className="page-section">
        <h2>8. Data security</h2>
        <p>
          NearShare uses WebRTC encryption to protect files and text during transfer. Received files may be stored in
          your browser, and NearShare does not add separate encryption to those stored files. Protect your devices and
          browser access to help keep them secure.
        </p>
        <p>
          We also take reasonable steps to maintain the security and reliability of the service. However, no method of
          transmission or electronic storage is completely secure, and we cannot guarantee absolute security.
        </p>
      </section>

      <section className="page-section">
        <h2>9. Your privacy choices</h2>
        <p>You can:</p>
        <ul>
          <li>Choose whether to use NearShare.</li>
          <li>Manage cookies through your browser settings.</li>
          <li>Use available browser privacy controls to limit analytics and tracking.</li>
          <li>Contact us with questions about privacy or the handling of information.</li>
        </ul>
      </section>

      <section className="page-section">
        <h2>10. Children's privacy</h2>
        <p>
          NearShare is not specifically directed at children, and we do not knowingly collect personal information from
          children through account registration.
        </p>
        <p>If you believe that a child has provided personal information through the service, please contact us.</p>
      </section>

      <section className="page-section">
        <h2>11. Changes to this Privacy Policy</h2>
        <p>We may update this Privacy Policy as NearShare evolves or when our data practices change.</p>
        <p>Any updates will be published on this page with a revised "Last updated" date.</p>
      </section>

      <section className="page-section">
        <h2>12. Contact us</h2>
        <p>If you have questions about this Privacy Policy or how NearShare handles information, please contact us:</p>
        <p>
          Email: <a href="mailto:pavlotrush024@gmail.com">pavlotrush024@gmail.com</a>
          <br />
          Website: <a href="https://near-share.com">https://near-share.com</a>
        </p>
      </section>
    </StaticPageLayout>
  )
}

export default PrivacyPolicyPage
