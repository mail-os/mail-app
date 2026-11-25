import { getServers, setServers } from 'node:dns/promises'
import { createTCPServer, Packet } from 'dns2'

export async function domainDnsFixture() {
  const txt = new Map<string, string[][]>()
  const mx = new Map<string, string[]>()
  const aliases = new Map<string, string>()
  const unavailable = new Set<string>()
  const beforeTxt = new Map<string, () => Promise<void>>()
  const server = createTCPServer(async (request, send) => {
    const response = Packet.createResponseFromRequest(request)
    const question = request.questions[0]
    if (!question) return
    const { name, type } = question
    const resource = { name, type, class: Packet.CLASS.IN, ttl: 15 }
    if (unavailable.has(name))
      response.header.rcode = 2
    else if (type === Packet.TYPE.TXT) {
      await beforeTxt.get(name)?.()
      const target = aliases.get(name)
      if (target)
        response.answers.push({ ...resource, type: Packet.TYPE.CNAME, domain: target })
      response.answers.push(...(txt.get(target ?? name) ?? []).map(data => ({ ...resource, name: target ?? name, data })))
    }
    else if (type === Packet.TYPE.MX)
      response.answers.push(...(mx.get(name) ?? []).map(exchange => ({ ...resource, exchange, priority: 10 })))
    void send(response)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('The DNS fixture did not start on loopback.')
  const previous = getServers()
  setServers([`127.0.0.1:${address.port}`])
  return {
    txt, mx, aliases, unavailable, beforeTxt,
    close() {
      setServers(previous)
      server.close()
    },
  }
}
