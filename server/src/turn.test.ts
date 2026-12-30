import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { createIceServers, readTurnConfig, TURN_CREDENTIAL_TTL_SECONDS } from './turn'

test('offers no relay unless both host and secret are configured', () => {
  assert.equal(readTurnConfig({ TURN_HOST: 'turn.example.com' }), null)
  assert.equal(readTurnConfig({ TURN_SECRET: 'secret' }), null)
  assert.deepEqual(createIceServers(null, 'peer'), [])
})

test('issues expiring credentials that coturn can verify', () => {
  const config = readTurnConfig({ TURN_HOST: 'turn.example.com', TURN_SECRET: 'secret' })
  const [server] = createIceServers(config, 'peer', 1_000_000)

  assert.equal(server.username, `${1000 + TURN_CREDENTIAL_TTL_SECONDS}:peer`)
  assert.equal(
    server.credential,
    createHmac('sha1', 'secret').update(server.username).digest('base64'),
  )
  assert.deepEqual(server.urls, [
    'turn:turn.example.com:3478?transport=udp',
    'turn:turn.example.com:3478?transport=tcp',
    'turns:turn.example.com:5349?transport=tcp',
  ])
})
