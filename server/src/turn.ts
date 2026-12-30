import { createHmac } from 'node:crypto'

// Credentials are only checked when a relay allocation is created, and every
// (re)pairing issues new ones.
export const TURN_CREDENTIAL_TTL_SECONDS = 6 * 60 * 60

export type TurnConfig = {
  host: string
  secret: string
  tlsPort: number
}

export function readTurnConfig(env: NodeJS.ProcessEnv): TurnConfig | null {
  const host = env.TURN_HOST?.trim()
  const secret = env.TURN_SECRET?.trim()

  if (!host || !secret) return null

  return { host, secret, tlsPort: Number(env.TURN_TLS_PORT || 5349) }
}

// Time-limited credentials for coturn's `use-auth-secret` mode.
export function createIceServers(
  config: TurnConfig | null,
  userId: string,
  now = Date.now(),
) {
  if (!config) return []

  const username = `${Math.floor(now / 1000) + TURN_CREDENTIAL_TTL_SECONDS}:${userId}`
  const credential = createHmac('sha1', config.secret)
    .update(username)
    .digest('base64')

  return [
    {
      urls: [
        `turn:${config.host}:3478?transport=udp`,
        `turn:${config.host}:3478?transport=tcp`,
        `turns:${config.host}:${config.tlsPort}?transport=tcp`,
      ],
      username,
      credential,
    },
  ]
}
