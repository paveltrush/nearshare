export type ConnectionRoute = {
  type: 'direct' | 'relay'
  // How this device reaches the relay; only known when its own candidate is relayed.
  relayProtocol: string
}

export async function getConnectionRoute(pc: RTCPeerConnection): Promise<ConnectionRoute | null> {
  const stats = await pc.getStats()
  const reports = new Map<string, Record<string, unknown>>()
  stats.forEach((report) => reports.set(report.id, report))
  const all = [...reports.values()]

  const pairId = all.find((report) => report.type === 'transport')?.selectedCandidatePairId
  // Firefox marks the pair itself instead of exposing it on the transport report.
  const pair = typeof pairId === 'string'
    ? reports.get(pairId)
    : all.find((report) => report.type === 'candidate-pair' && report.selected === true)
  if (!pair) return null

  const local = reports.get(String(pair.localCandidateId))
  const remote = reports.get(String(pair.remoteCandidateId))
  const relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay'

  return {
    type: relayed ? 'relay' : 'direct',
    relayProtocol: local?.candidateType === 'relay' ? String(local.relayProtocol ?? 'unknown') : 'unknown',
  }
}
