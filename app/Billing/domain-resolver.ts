import { randomInt } from 'node:crypto'
import { getServers } from 'node:dns/promises'
import { createConnection, isIP } from 'node:net'
import { Packet } from 'dns2'

const comparableName = (name: string) => name.replace(/\.$/, '').toLowerCase()

function resolverAddress(server: string) {
  if (isIP(server)) return { host: server, port: 53 }
  const url = new URL(`dns://${server}`)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!isIP(host))
    throw new Error('Expected a configured DNS resolver address.')
  return { host, port: Number(url.port || 53) }
}

async function query(server: string, name: string, type: number) {
  const request = new Packet()
  request.header.id = randomInt(65536)
  request.header.rd = 1
  request.questions.push(new Packet.Question(name, type, Packet.CLASS.IN))
  const body = request.toBuffer()
  const size = Buffer.alloc(2)
  size.writeUInt16BE(body.length)

  // TCP accommodates split DKIM keys that exceed one DNS datagram. Decode
  // each resource record independently because Bun 1.4.4 flattens TXT chunks.
  const socket = createConnection({ ...resolverAddress(server), signal: AbortSignal.timeout(1800) })
  let response: InstanceType<typeof Packet>
  try {
    socket.write(Buffer.concat([size, body]))
    response = Packet.parse(await Packet.readStream(socket))
  }
  finally {
    socket.destroy()
  }
  const question = response.questions[0]
  const { header } = response
  if (!header.qr || header.opcode || header.tc || header.id !== request.header.id || response.errors.length
    || response.questions.length !== 1 || !question || question.type !== type || question.class !== Packet.CLASS.IN
    || comparableName(question.name) !== name)
    throw new Error('Invalid DNS response.')
  if (header.rcode === 3)
    return []
  if (header.rcode !== 0)
    throw new Error('The DNS resolver could not answer.')

  const answers = response.answers.filter(answer => answer.class === Packet.CLASS.IN)
  const names = new Set<string>()
  let lookup: string | undefined = name
  while (lookup && !names.has(lookup)) {
    names.add(lookup)
    const alias = answers.find(answer => answer.type === Packet.TYPE.CNAME && comparableName(answer.name) === lookup)?.domain
    lookup = alias ? comparableName(alias) : undefined
  }
  return answers.filter(answer => answer.type === type && names.has(comparableName(answer.name)))
}

export async function resolveDomainRecords(name: string, type: 'TXT' | 'MX') {
  for (const server of getServers().slice(0, 2)) {
    try {
      return await query(server, name, Packet.TYPE[type])
    }
    catch { /* Try the next configured resolver if this one cannot answer. */ }
  }
  throw new Error('DNS resolution is unavailable.')
}
