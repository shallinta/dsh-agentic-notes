// Compatibility seam for protected GUI routes. A carrier-supplied Peer is
// already admitted; never reauthenticate it or substitute browserPeer. Older
// carriers may require admit(), or the legacy owner-only requestRejection().
const ownerStatus = (peer) => {
  if (!peer || typeof peer !== 'object') return 503
  if (peer.signal?.aborted) return 401
  return peer.principal?.kind === 'owner' ? undefined : 403
}
export function ownerRequestRejection(ctx, request, peer) {
  try {
    if (peer !== undefined) return ownerStatus(peer)
    const connection = ctx.get('connection')
    if (typeof connection?.admit === 'function') {
      const admission = connection.admit(request)
      if (!admission || typeof admission !== 'object') return 503
      if (Object.hasOwn(admission, 'rejection')) return [401, 403, 503].includes(admission.rejection) ? admission.rejection : 503
      if (!Object.hasOwn(admission, 'peer')) return 503
      return ownerStatus(admission.peer)
    }
    if (typeof connection?.requestRejection === 'function') {
      const status = connection.requestRejection(request)
      if (status === undefined || status === null || status === false) return undefined
      return [401, 403, 503].includes(status) ? status : 403
    }
    return 503
  } catch { return 503 } // unavailable/broken authentication always fails closed
}
