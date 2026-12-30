import StaticPageLayout from './StaticPageLayout.tsx'

const steps = [
  { title: 'Open NearShare on two devices.', text: 'Visit the website on the device you want to send from and the device you want to receive on.' },
  { title: 'Connect using a pairing code.', text: 'The receiving device displays a unique code. Enter that code on the sending device to connect them.' },
  { title: 'Establish a direct connection.', text: 'NearShare uses a signaling service to help the devices find each other and establish a WebRTC connection.' },
  { title: 'Transfer your content.', text: 'Once connected, files and text are exchanged directly between the browsers, or through an encrypted relay if no direct route is available.' },
]

const useCases = [
  { title: 'Photos and videos', text: 'Move media from your phone to your computer.' },
  { title: 'Documents', text: 'Transfer PDFs, reports, and other files without emailing them to yourself.' },
  { title: 'Text and links', text: 'Share copied text, URLs, and other information between devices.' },
  { title: 'Different platforms', text: 'Connect devices using different operating systems through a web browser.' },
]

function AboutPage() {
  return (
    <StaticPageLayout title="About | NearShare">
      <section>
        <h1>About NearShare</h1>
        <p className="page-lead">Sharing between your devices should be simple.</p>
        <p>
          NearShare is a simple way to transfer files, text, and links directly between your devices — without emailing
          files to yourself, sending messages, or uploading everything to cloud storage.
        </p>
        <p>
          Whether you're moving a photo from your phone to your computer, sharing a document, or transferring a link,
          NearShare makes the process straightforward.
        </p>
        <p>Open NearShare on both devices, connect them with a pairing code, and start sharing.</p>
      </section>

      <section className="page-section">
        <h2>Why I created NearShare</h2>
        <p>The idea behind NearShare came from a problem I experienced myself.</p>
        <p>
          I often needed to move files, photos, text, or links between my phone and my computer. It sounds like a simple
          task, but I kept running into the same inconvenience.
        </p>
        <p>
          I would email files to myself, send messages through a messenger, or upload something to cloud storage just to
          access it on another device. Sometimes I only needed to move a single photo or copy a short piece of text, yet I
          had to go through several unnecessary steps.
        </p>
        <p>I thought there should be a better way.</p>
        <p>
          I wanted something simple that would let me connect my own devices and transfer files directly — without
          creating accounts, installing additional applications, or relying on messaging services as a workaround.
        </p>
        <p>That is why I started building NearShare.</p>
        <p>
          My goal was to create a convenient and privacy-conscious way to move files and information between devices,
          making everyday file sharing a little less frustrating.
        </p>
      </section>

      <section className="page-section">
        <h2>How NearShare works</h2>
        <p>
          NearShare uses WebRTC (Web Real-Time Communication), a modern technology that enables browsers to establish
          direct connections and exchange data.
        </p>
        <p>Here's how a transfer works:</p>
        <ol className="page-steps">
          {steps.map((step) => (
            <li key={step.title}>
              <strong>{step.title}</strong> {step.text}
            </li>
          ))}
        </ol>
      </section>

      <section className="page-section">
        <h2>What is WebRTC?</h2>
        <p>
          WebRTC is an open technology built into modern web browsers. It allows devices to communicate with each other in
          real time without requiring a traditional file-upload and download service.
        </p>
        <p>
          NearShare uses WebRTC DataChannels to transfer files and text between connected devices. WebRTC encrypts data
          sent over these connections, helping protect transfers while they are in progress.
        </p>
        <p>
          The signaling server helps establish the connection, but the actual file and text transfer takes place over the
          WebRTC connection between the devices.
        </p>
      </section>

      <section className="page-section">
        <h2>Built for everyday sharing</h2>
        <p>NearShare is useful whenever you need to move something from one device to another.</p>
        <ul className="page-cards">
          {useCases.map((item) => (
            <li key={item.title}>
              <strong>{item.title}</strong>
              <span>{item.text}</span>
            </li>
          ))}
        </ul>
        <p>
          No account is required, and there is no application to install. Just open the website on both devices and
          connect.
        </p>
      </section>

      <section className="page-section">
        <h2>Our purpose</h2>
        <p>NearShare was created around one simple idea:</p>
        <blockquote>Moving something between your own devices shouldn't be complicated.</blockquote>
        <p>
          I want NearShare to make file sharing feel natural — something you can do in a few seconds without thinking
          about email attachments, messenger conversations, or cloud storage links.
        </p>
        <p>It's a small solution to an everyday problem, built to make sharing simpler.</p>
      </section>

      <section className="page-cta">
        <p>Open NearShare. Connect your devices. Share directly.</p>
        <a className="page-button" href="/">Open NearShare</a>
      </section>
    </StaticPageLayout>
  )
}

export default AboutPage
